/**
 * The seam between the ruling record and a cart that is about to be taxed.
 *
 * Everything else in this library could be deleted without changing a single
 * invoice, because upstream @medusajs/tax never consults it. This file is what
 * makes the refusals reach a buyer: `assertCartTaxGoverned` is called from the
 * `setTaxLineContext` hook that both updateTaxLinesWorkflow and
 * upsertTaxLinesWorkflow expose — the step that runs after the cart is fetched
 * and immediately before getItemTaxLinesStep calls getTaxLines. Throwing there
 * fails the workflow, so a PH cart whose VAT is unruled cannot be priced at
 * ₱0.00 VAT and presented as a zero-rated sale.
 *
 * Governance is opt-in per jurisdiction and the opt-in is the policy row
 * itself. A country with no `ubid_tax_policy` row — every European region the
 * seed script created — is not governed and this function returns without
 * reading anything else, so no existing checkout changes behaviour. A country
 * WITH a row is governed, and the only way out of refusal is to record the
 * rulings and activate: there is deliberately no flag, no env var and no
 * "allow zero" short-circuit, because each of those is a way to reinstate the
 * silence the ruling record exists to end.
 *
 * On a database where the migration has not been applied there is no policy
 * table and therefore no governed jurisdiction. That is honest rather than
 * convenient: applying ops/migrations/2026-12-25-ubid-ph-vat.sql and
 * ops/migrations/2026-12-25-ubid-tax-governance.sql is the act that brings PH
 * tax under uBid governance, and until then nothing here claims otherwise.
 */

import { toMinor } from "../ubid-ledger/money"
import { assertLedgerRepresentable } from "./invariants"
import { assertRuled, isInForce, listPolicies } from "./policy"
import { rateToBps, resolveDefaultRate, TaxRateUnusable } from "./resolve"
import { TaxConfigurationDrift } from "./quote"
import type { RuledTaxPolicy, SqlRunner, TaxAddress } from "./types"

export class CartTaxRefused extends Error {
  readonly jurisdiction: string
  readonly reason_code: string
  constructor(jurisdiction: string, reasonCode: string, detail: string) {
    super(
      `refusing to compute tax lines for a ${jurisdiction} cart — ${detail} ` +
        `Charging nothing here would be recorded as a zero-rated sale, which ` +
        `is a declaration nobody made.`
    )
    this.name = "CartTaxRefused"
    this.jurisdiction = jurisdiction
    this.reason_code = reasonCode
  }
}

/** What the hook can see of a cart, read structurally from the workflow input. */
export interface CartTaxSubject {
  cart_id: string | null
  currency_code: string | null
  address: TaxAddress
  taxable_amounts_minor: number[]
}

const readRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const readString = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null

const readArray = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : []

const readQuantity = (value: unknown): number => {
  const n = typeof value === "number" ? value : Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

/**
 * A line's taxable base in minor units, or null when it cannot be read.
 *
 * Null rather than a throw: representability is a secondary assertion and a
 * cart whose line shape this cannot parse must still be governed by the
 * policy checks above it. The amount is `unit_price × quantity`, which is what
 * upstream's calculateTaxTotal multiplies by the rate before promotions are
 * subtracted — an item carrying an adjustment is taxed on less than this, so
 * the survey is a lower bound on what the ledger will be handed, not a
 * complete account of it.
 */
const taxableMinor = (
  amount: unknown,
  quantity: number,
  currencyCode: string
): number | null => {
  if (typeof amount !== "string" && typeof amount !== "number") {
    return null
  }
  const raw = String(amount).trim()
  if (!/^-?\d+(\.\d+)?$/.test(raw)) {
    return null
  }
  try {
    return toMinor(raw, currencyCode) * quantity
  } catch {
    return null
  }
}

export const cartTaxSubject = (cart: unknown): CartTaxSubject => {
  const row = readRecord(cart)
  const address = readRecord(row?.shipping_address)
  const currencyCode = readString(row?.currency_code)

  const amounts: number[] = []
  if (currencyCode) {
    for (const item of readArray(row?.items)) {
      const line = readRecord(item)
      const quantity = readQuantity(line?.quantity)
      if (!line || quantity === 0) continue
      const minor = taxableMinor(line.unit_price, quantity, currencyCode)
      if (minor !== null) amounts.push(minor)
    }
    for (const method of readArray(row?.shipping_methods)) {
      const shipping = readRecord(method)
      if (!shipping) continue
      const minor = taxableMinor(shipping.amount, 1, currencyCode)
      if (minor !== null) amounts.push(minor)
    }
  }

  return {
    cart_id: readString(row?.id),
    currency_code: currencyCode,
    address: {
      country_code: readString(address?.country_code) ?? "",
      province_code: readString(address?.province),
    },
    taxable_amounts_minor: amounts,
  }
}

/**
 * Whether this database carries the ruling record at all.
 *
 * `to_regclass` rather than a failed query, for the same reason the migrations
 * guard their upstream writes with it: ops/ migrations are applied to scratch
 * databases, and a missing table is a fact to read rather than an exception to
 * swallow.
 */
const policyRecordExists = async (knex: SqlRunner): Promise<boolean> => {
  const { rows } = await knex.raw(
    `SELECT to_regclass('public.ubid_tax_policy') IS NOT NULL AS present`
  )
  return rows[0]?.present === true
}

const assertUpstreamAgrees = async (
  knex: SqlRunner,
  subject: CartTaxSubject,
  policy: RuledTaxPolicy,
  jurisdiction: string
): Promise<void> => {
  const resolved = await resolveDefaultRate(knex, subject.address)

  if (resolved.rate.id !== policy.medusa_tax_rate_id) {
    throw new CartTaxRefused(
      jurisdiction,
      "RATE_NOT_THE_RULED_ONE",
      `the ACTIVE policy names tax_rate ${policy.medusa_tax_rate_id} but the ` +
        `rate upstream will apply to this address is ${resolved.rate.id}.`
    )
  }

  const upstreamRate = resolved.rate.rate
  if (upstreamRate === null) {
    throw new TaxRateUnusable(
      resolved.rate.id,
      `its rate is NULL, which the system tax provider reads as 0%`
    )
  }

  const upstreamBps = rateToBps(upstreamRate)
  if (upstreamBps !== policy.rate_bps) {
    throw new TaxConfigurationDrift(policy.rate_bps, upstreamBps, resolved.rate.id)
  }
}

/**
 * Refuse to let tax lines be computed for a governed jurisdiction whose VAT
 * nobody has ruled, or whose ruling does not match what upstream would charge.
 *
 * Returns silently for an ungoverned country, for a cart with no shipping
 * country yet, and on a database with no ruling record. Everything else either
 * passes every check or throws, and the throw is what the buyer's checkout
 * sees instead of a ₱0.00 VAT line.
 */
export const assertCartTaxGoverned = async (
  knex: SqlRunner,
  subject: CartTaxSubject
): Promise<void> => {
  const country = subject.address.country_code.trim().toLowerCase()
  if (!country) {
    return
  }
  if (!(await policyRecordExists(knex))) {
    return
  }

  const jurisdiction = country.toUpperCase()
  const policies = await listPolicies(knex, jurisdiction)
  if (policies.length === 0) {
    return
  }

  const standard = policies.find((p) => p.scope === "STANDARD") ?? null
  const policy = assertRuled(standard, jurisdiction, "STANDARD")

  // RULED is a decision on paper. Charging needs the upstream row as well, and
  // the DDL in 2026-12-25-ubid-tax-governance.sql will not let ACTIVE be
  // reached without one — so a RULED-but-not-ACTIVE policy means the owner
  // decided and has not yet switched it on, which is still a refusal.
  if (!isInForce(policy)) {
    throw new CartTaxRefused(
      jurisdiction,
      "RULED_BUT_NOT_ACTIVE",
      `the STANDARD policy is ${policy.state} and no upstream tax_rate is ` +
        `linked, so @medusajs/tax would return an empty tax-line list.`
    )
  }

  await assertUpstreamAgrees(knex, subject, policy, jurisdiction)

  for (const amountMinor of subject.taxable_amounts_minor) {
    assertLedgerRepresentable(amountMinor, policy.rate_bps, policy.pricing_mode)
  }
}
