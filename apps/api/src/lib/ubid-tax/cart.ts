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
 * The third workflow that reaches getItemTaxLinesStep is
 * updateOrderTaxLinesWorkflow, and it is governed from ./order.ts — same
 * checks, a different reader, because its hook payload is `{ order, … }` and a
 * cart-shaped reader pointed at it refuses nothing at all.
 *
 * The refusals are MedusaErrors of type NOT_ALLOWED (→ HTTP 400 with the
 * message intact). See ./errors.ts for why that matters more than it looks.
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

import { TaxRefusal } from "./errors"
import { assertLedgerRepresentable } from "./invariants"
import { assertRuled, isInForce, listPolicies } from "./policy"
import { rateToBps, resolveDefaultRate, TaxRateUnusable } from "./resolve"
import { TaxConfigurationDrift } from "./quote"
import {
  readAddress,
  readArray,
  readRecord,
  readString,
  taxableAmountsMinor,
} from "./read"
import type { RuledTaxPolicy, SqlRunner, TaxAddress } from "./types"

/**
 * What the thing being taxed is called in a refusal message.
 *
 * Only ever "cart" or "order", and it is not cosmetic: an operator reading a
 * 400 needs to know whether a storefront checkout or a seller's order edit was
 * refused, because the two have different owners and different urgency.
 */
export type TaxSubjectKind = "cart" | "order"

export class CartTaxRefused extends TaxRefusal {
  readonly jurisdiction: string
  readonly subject_kind: TaxSubjectKind
  constructor(
    jurisdiction: string,
    reasonCode: string,
    detail: string,
    subjectKind: TaxSubjectKind = "cart"
  ) {
    super(
      "CartTaxRefused",
      reasonCode,
      `refusing to compute tax lines for a ${jurisdiction} ${subjectKind} — ${detail} ` +
        `Charging nothing here would be recorded as a zero-rated sale, which ` +
        `is a declaration nobody made.`
    )
    this.jurisdiction = jurisdiction
    this.subject_kind = subjectKind
  }
}

/** What the hook can see of a cart, read structurally from the workflow input. */
export interface CartTaxSubject {
  cart_id: string | null
  currency_code: string | null
  address: TaxAddress
  taxable_amounts_minor: number[]
}

/**
 * Read a CART. Takes the cart object itself, which is what the two cart
 * workflows put under `cart` in the setTaxLineContext payload.
 *
 * Do not point this at an order hook payload: `readRecord(order_payload).items`
 * does not exist on it, `shipping_address` does not exist on it, and the
 * result is a subject with `country_code: ""` that every governance check
 * returns on. See ./order.ts for the order-shaped reader.
 */
export const cartTaxSubject = (cart: unknown): CartTaxSubject => {
  const row = readRecord(cart)
  const currencyCode = readString(row?.currency_code)

  return {
    cart_id: readString(row?.id),
    currency_code: currencyCode,
    address: readAddress(row?.shipping_address),
    taxable_amounts_minor: taxableAmountsMinor(
      readArray(row?.items),
      readArray(row?.shipping_methods),
      currencyCode
    ),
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
  address: TaxAddress,
  policy: RuledTaxPolicy,
  jurisdiction: string,
  subjectKind: TaxSubjectKind
): Promise<void> => {
  const resolved = await resolveDefaultRate(knex, address)

  if (resolved.rate.id !== policy.medusa_tax_rate_id) {
    throw new CartTaxRefused(
      jurisdiction,
      "RATE_NOT_THE_RULED_ONE",
      `the ACTIVE policy names tax_rate ${policy.medusa_tax_rate_id} but the ` +
        `rate upstream will apply to this address is ${resolved.rate.id}.`,
      subjectKind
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
 * The governance check itself, against one address and one set of taxable
 * amounts.
 *
 * Split out of `assertCartTaxGoverned` so that ./order.ts can reuse the
 * *checking* without reusing the *reading*. That distinction is the whole
 * lesson of C1: the policy logic is identical for a cart and an order, but the
 * shape of the thing being read is not, and a reader that silently returns
 * `country_code: ""` for the wrong shape turns this entire mechanism into a
 * no-op. So the subject readers are separate and typed, and this is the one
 * place either of them can end up.
 *
 * Returns silently for an ungoverned country, for a subject with no shipping
 * country yet, and on a database with no ruling record. Everything else either
 * passes every check or throws a `TaxRefusal` (→ HTTP 400), and the throw is
 * what the buyer's checkout or the seller's order edit sees instead of a ₱0.00
 * VAT line.
 */
export const assertTaxGovernedForAddress = async (
  knex: SqlRunner,
  address: TaxAddress,
  amountsMinor: number[],
  subjectKind: TaxSubjectKind = "cart"
): Promise<void> => {
  const country = address.country_code.trim().toLowerCase()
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
        `linked, so @medusajs/tax would return an empty tax-line list.`,
      subjectKind
    )
  }

  await assertUpstreamAgrees(knex, address, policy, jurisdiction, subjectKind)

  for (const amountMinor of amountsMinor) {
    assertLedgerRepresentable(amountMinor, policy.rate_bps, policy.pricing_mode)
  }
}

/**
 * Refuse to let tax lines be computed for a governed jurisdiction whose VAT
 * nobody has ruled, or whose ruling does not match what upstream would charge.
 *
 * This is the cart half. `assertOrderTaxGoverned` in ./order.ts is the other.
 */
export const assertCartTaxGoverned = async (
  knex: SqlRunner,
  subject: CartTaxSubject
): Promise<void> =>
  assertTaxGovernedForAddress(
    knex,
    subject.address,
    subject.taxable_amounts_minor,
    "cart"
  )
