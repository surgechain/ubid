/** Philippine VAT types. Integer minor units and basis points throughout. */

export type TaxScope = "STANDARD" | "ZERO_RATED" | "EXEMPT"
export type PolicyState = "UNRULED" | "RULED" | "ACTIVE" | "SUSPENDED"
export type PricingMode = "INCLUSIVE" | "EXCLUSIVE"
export type StatutoryTaxpayer = "MARKETPLACE" | "SELLER"
export type RegistrationState =
  | "UNKNOWN"
  | "NOT_REGISTERED"
  | "VAT_REGISTERED"
  | "NON_VAT"

/**
 * Rounding to the centavo, stated rather than inherited.
 *
 * HALF_UP is the conventional commercial choice and the one BIR-facing
 * documents are produced with. HALF_EVEN is offered because a system that
 * rounds thousands of lines the same direction accumulates a bias, and some
 * owners rule for the unbiased mode. There is no third option and no default
 * buried in a float: the mode is always passed.
 */
export type RoundingMode = "HALF_UP" | "HALF_EVEN"

/** A ruling record as stored. Every ruled field is nullable until it is ruled. */
export interface TaxPolicy {
  jurisdiction: string
  scope: TaxScope
  state: PolicyState
  rate_bps: number | null
  pricing_mode: PricingMode | null
  statutory_taxpayer: StatutoryTaxpayer | null
  registration_state: RegistrationState | null
  tin: string | null
  medusa_tax_rate_id: string | null
  medusa_tax_region_id: string | null
  ruling_ref: string | null
  ruled_by: string | null
  ruled_at: Date | string | null
}

/** A policy that has passed `assertRuled`: the nullable fields are settled. */
export interface RuledTaxPolicy extends TaxPolicy {
  state: "RULED" | "ACTIVE"
  rate_bps: number
  pricing_mode: PricingMode
  statutory_taxpayer: StatutoryTaxpayer
  registration_state: RegistrationState
  tin: string
}

/**
 * One VAT computation, in minor units, closed under addition:
 * `net_minor + vat_minor === gross_minor` exactly, always. The residual
 * centavo of a division is absorbed into `net`, never dropped, so no caller
 * can reconstruct a total that disagrees with the one charged.
 */
export interface VatBreakdown {
  net_minor: number
  vat_minor: number
  gross_minor: number
  rate_bps: number
  pricing_mode: PricingMode
  rounding: RoundingMode
  currency_code: string
}

/** The address fields tax resolution actually reads. */
export interface TaxAddress {
  country_code: string
  province_code?: string | null
}

/** What `resolveTaxRegion` found upstream, before any rate is considered. */
export interface ResolvedTaxRegion {
  country_region_id: string
  province_region_id: string | null
  provider_id: string | null
}

/** An upstream `tax_rate` row, as the resolver reads it. */
export interface UpstreamTaxRate {
  id: string
  tax_region_id: string
  rate: number | null
  code: string
  name: string
  is_default: boolean
}

/** A minimal SQL runner. Matches the `knex.raw` shape the other uBid libs use. */
export interface SqlRunner {
  raw(
    sql: string,
    binds?: Record<string, unknown>
  ): Promise<{ rows: Record<string, unknown>[] }>
}
