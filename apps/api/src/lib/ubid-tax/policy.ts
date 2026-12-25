/**
 * Reading the ruling record, and refusing to proceed without one.
 *
 * Every function here fails closed. The alternative — returning a zero rate
 * when no policy is ruled — is precisely the behaviour that put 111 orders
 * through this system with no VAT on any of them, because a zero rate and a
 * missing rate render identically on an invoice.
 */

import { TaxRefusal } from "./errors"
import type {
  PolicyState,
  PricingMode,
  RegistrationState,
  RuledTaxPolicy,
  SqlRunner,
  StatutoryTaxpayer,
  TaxPolicy,
  TaxScope,
} from "./types"

export class TaxPolicyMissing extends TaxRefusal {
  readonly jurisdiction: string
  readonly scope: TaxScope
  constructor(jurisdiction: string, scope: TaxScope) {
    super(
      "TaxPolicyMissing",
      "TAX_POLICY_MISSING",
      `no tax policy recorded for ${jurisdiction}/${scope}. ` +
        `Run ops/migrations/2026-12-25-ubid-ph-vat.sql; it seeds the scope in state UNRULED.`
    )
    this.jurisdiction = jurisdiction
    this.scope = scope
  }
}

/**
 * The refusal a PH buyer meets today, and therefore the one whose wording has
 * to be legible to the operator reading it off a 400 — it names the
 * jurisdiction, the scope, the state and every outstanding ruling by name, so
 * the next action is "record these rulings and activate", not "look in the
 * logs".
 */
export class TaxPolicyUnruled extends TaxRefusal {
  readonly jurisdiction: string
  readonly scope: TaxScope
  readonly state: PolicyState
  readonly outstanding: string[]
  constructor(policy: TaxPolicy, outstanding: string[]) {
    super(
      "TaxPolicyUnruled",
      "TAX_POLICY_UNRULED",
      `tax policy ${policy.jurisdiction}/${policy.scope} is ${policy.state}; ` +
        `refusing to compute VAT. Outstanding owner rulings: ${outstanding.join(", ")}. ` +
        `Defaulting to zero would be indistinguishable from a correct zero-rated sale.`
    )
    this.jurisdiction = policy.jurisdiction
    this.scope = policy.scope
    this.state = policy.state
    this.outstanding = outstanding
  }
}

const POLICY_COLUMNS = `jurisdiction, scope, state, rate_bps, pricing_mode,
  statutory_taxpayer, registration_state, tin, medusa_tax_rate_id,
  medusa_tax_region_id, ruling_ref, ruled_by, ruled_at`

const asString = (value: unknown): string | null =>
  typeof value === "string" ? value : null

const asInteger = (value: unknown): number | null => {
  if (value === null || value === undefined) return null
  const n = typeof value === "number" ? value : Number(value)
  return Number.isSafeInteger(n) ? n : null
}

const rowToPolicy = (row: Record<string, unknown>): TaxPolicy => ({
  jurisdiction: String(row.jurisdiction),
  scope: String(row.scope) as TaxScope,
  state: String(row.state) as PolicyState,
  rate_bps: asInteger(row.rate_bps),
  pricing_mode: asString(row.pricing_mode) as PricingMode | null,
  statutory_taxpayer: asString(row.statutory_taxpayer) as StatutoryTaxpayer | null,
  registration_state: asString(row.registration_state) as RegistrationState | null,
  tin: asString(row.tin),
  medusa_tax_rate_id: asString(row.medusa_tax_rate_id),
  medusa_tax_region_id: asString(row.medusa_tax_region_id),
  ruling_ref: asString(row.ruling_ref),
  ruled_by: asString(row.ruled_by),
  ruled_at: row.ruled_at instanceof Date ? row.ruled_at : asString(row.ruled_at),
})

export const loadPolicy = async (
  knex: SqlRunner,
  jurisdiction: string,
  scope: TaxScope
): Promise<TaxPolicy | null> => {
  const { rows } = await knex.raw(
    `SELECT ${POLICY_COLUMNS} FROM ubid_tax_policy
      WHERE jurisdiction = :j AND scope = :s`,
    { j: jurisdiction, s: scope }
  )
  return rows.length ? rowToPolicy(rows[0]) : null
}

export const listPolicies = async (
  knex: SqlRunner,
  jurisdiction: string
): Promise<TaxPolicy[]> => {
  const { rows } = await knex.raw(
    `SELECT ${POLICY_COLUMNS} FROM ubid_tax_policy
      WHERE jurisdiction = :j ORDER BY scope`,
    { j: jurisdiction }
  )
  return rows.map(rowToPolicy)
}

/**
 * The decisions a policy is still missing, named individually.
 *
 * Named rather than counted because the owner has to make each one, and a
 * message that says "policy incomplete" sends them looking for which part.
 */
export const outstandingRulings = (policy: TaxPolicy): string[] => {
  const missing: string[] = []
  if (policy.rate_bps === null) missing.push("rate (basis points)")
  if (policy.pricing_mode === null) {
    missing.push("pricing mode (VAT-inclusive or VAT-exclusive display)")
  }
  if (policy.statutory_taxpayer === null) {
    missing.push("statutory taxpayer (marketplace or seller)")
  }
  if (policy.registration_state === null || policy.registration_state === "UNKNOWN") {
    missing.push("VAT registration status")
  }
  if (policy.tin === null || policy.tin.trim() === "") missing.push("TIN")
  if (policy.ruling_ref === null || policy.ruling_ref.trim() === "") {
    missing.push("ruling reference (the authority the rate is taken from)")
  }
  if (policy.ruled_by === null || policy.ruled_by.trim() === "") {
    missing.push("ruled_by (who made the decision)")
  }
  if (policy.ruled_at === null) missing.push("ruled_at")
  return missing
}

/**
 * Narrow a policy to one that may be used for computation, or throw.
 *
 * SUSPENDED is rejected even though it carries a complete set of values: a
 * suspended policy is one the owner has deliberately taken out of service, and
 * honouring it would make the suspension decorative.
 */
export const assertRuled = (
  policy: TaxPolicy | null,
  jurisdiction: string,
  scope: TaxScope
): RuledTaxPolicy => {
  if (!policy) {
    throw new TaxPolicyMissing(jurisdiction, scope)
  }

  const outstanding = outstandingRulings(policy)
  if (outstanding.length > 0) {
    throw new TaxPolicyUnruled(policy, outstanding)
  }
  if (policy.state !== "RULED" && policy.state !== "ACTIVE") {
    throw new TaxPolicyUnruled(policy, [`state is ${policy.state}, not RULED or ACTIVE`])
  }

  return policy as RuledTaxPolicy
}

/**
 * Whether the policy is not merely decided but actually in force — a ruled
 * policy with no upstream tax_rate behind it charges nothing, because
 * @medusajs/tax resolves an empty rate set to an empty tax-line list.
 */
export const isInForce = (policy: TaxPolicy): boolean =>
  policy.state === "ACTIVE" &&
  policy.medusa_tax_rate_id !== null &&
  policy.medusa_tax_region_id !== null
