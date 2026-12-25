/**
 * The one entry point callers should use: "what VAT applies to this amount, at
 * this address?"
 *
 * It answers only when the ruling record and the upstream configuration agree.
 * Two sources of truth for a tax rate is one too many, so a drift between
 * `ubid_tax_policy.rate_bps` (what the owner ruled) and `tax_rate.rate` (what
 * the system provider will actually apply) is a refusal rather than a
 * preference for either.
 */

import { TaxRefusal } from "./errors"
import { assertBreakdownCloses, assertLedgerRepresentable } from "./invariants"
import { assertRuled, loadPolicy } from "./policy"
import { rateToBps, resolveDefaultRate } from "./resolve"
import { computeVat } from "./vat"
import type {
  RoundingMode,
  RuledTaxPolicy,
  SqlRunner,
  TaxAddress,
  TaxScope,
  UpstreamTaxRate,
  VatBreakdown,
} from "./types"

export class TaxConfigurationDrift extends TaxRefusal {
  readonly policy_rate_bps: number
  readonly upstream_rate_bps: number
  constructor(policyBps: number, upstreamBps: number, taxRateId: string) {
    super(
      "TaxConfigurationDrift",
      "TAX_CONFIGURATION_DRIFT",
      `ruled rate (${policyBps} bps) disagrees with upstream tax_rate ${taxRateId} ` +
        `(${upstreamBps} bps). Refusing to pick one: the invoice and the ruling ` +
        `must say the same thing.`
    )
    this.policy_rate_bps = policyBps
    this.upstream_rate_bps = upstreamBps
  }
}

export interface VatQuoteRequest {
  address: TaxAddress
  /**
   * The amount as the storefront holds it, in minor units. Whether this is net
   * or gross is determined by the ruled pricing mode, not by the caller — a
   * caller that decides which it is will eventually decide wrongly.
   */
  amount_minor: number
  currency_code: string
  jurisdiction: string
  scope?: TaxScope
  rounding: RoundingMode
  /**
   * Skip the upstream tax_rate lookup. Only for answering "what WOULD this
   * rate do" before a rate exists — never on a path that charges a buyer.
   */
  policy_only?: boolean
}

export interface VatQuote {
  breakdown: VatBreakdown
  policy: RuledTaxPolicy
  upstream_rate: UpstreamTaxRate | null
  tax_region_id: string | null
}

export const quoteVat = async (
  knex: SqlRunner,
  request: VatQuoteRequest
): Promise<VatQuote> => {
  const scope = request.scope ?? "STANDARD"
  const policy = assertRuled(
    await loadPolicy(knex, request.jurisdiction, scope),
    request.jurisdiction,
    scope
  )

  let upstreamRate: UpstreamTaxRate | null = null
  let taxRegionId: string | null = null

  if (!request.policy_only) {
    const resolved = await resolveDefaultRate(knex, request.address)
    upstreamRate = resolved.rate
    taxRegionId = resolved.region.province_region_id ?? resolved.region.country_region_id

    const upstreamBps = rateToBps(resolved.rate.rate as number)
    if (upstreamBps !== policy.rate_bps) {
      throw new TaxConfigurationDrift(policy.rate_bps, upstreamBps, resolved.rate.id)
    }
  }

  const breakdown = assertBreakdownCloses(
    computeVat(
      request.amount_minor,
      policy.rate_bps,
      policy.pricing_mode,
      request.currency_code,
      request.rounding
    )
  )

  // The line this library produces is always whole centavos. This asserts the
  // separate question of whether UPSTREAM's un-rounded arithmetic on the same
  // amount will survive the ledger's precision check.
  assertLedgerRepresentable(
    request.amount_minor,
    policy.rate_bps,
    policy.pricing_mode
  )

  return { breakdown, policy, upstream_rate: upstreamRate, tax_region_id: taxRegionId }
}
