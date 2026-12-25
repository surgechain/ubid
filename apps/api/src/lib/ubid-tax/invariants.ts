/**
 * The invariants that must hold before any PH rate is switched on.
 *
 * Neither the commission module nor the ledger is modified by this lane — both
 * are frozen. What this file does is assert, ahead of time, the two ways a
 * nonzero rate changes their behaviour without either of them being touched.
 *
 * ── 1. The commission base moves under inclusive pricing ──────────────────
 *
 * @medusajs/utils/dist/totals/line-item/index.js computes, for a tax-inclusive
 * item, `subtotal = unit_price * qty / (1 + rate)`. `item.subtotal` is
 * therefore the NET amount for inclusive lines and the GROSS amount for
 * exclusive ones. Commission bases on exactly that field
 * (packages/core/src/modules/commission/service.ts:211,
 * `let baseAmount = item.subtotal`), with an `include_tax` flag that adds
 * `tax_total` back on. So ruling PH prices VAT-inclusive shrinks every
 * commission base by 1/(1 + rate) — a 10.71% cut at a 12% rate — with no
 * change to the commission module at all. That is a consequence of the
 * pricing-mode ruling, and the owner has to see it before making the ruling,
 * not after.
 *
 * ── 2. The ledger refuses fractional centavos, and upstream produces them ──
 *
 * apps/api/src/lib/ubid-ledger/allocation.ts:94 computes each line as
 * `toMinor(i.subtotal, currency) + toMinor(i.tax_total ?? 0, currency)`, and
 * apps/api/src/lib/ubid-ledger/money.ts throws MoneyPrecisionError on any value
 * carrying more precision than the currency holds — by design, because
 * "Refusing an unknown currency is the point".
 *
 * Upstream never rounds either field to the minor unit. BigNumber keeps the
 * full-precision value and serialises it (totals/big-number.js toJSON), and
 * calculateTaxTotal is a plain `amount * rate / 100`. So a ₱99.99 line at 12%
 * exclusive yields a tax_total of 11.9988, and allocation throws. An inclusive
 * ₱100.00 line is worse: subtotal becomes 89.285714…, so BOTH terms throw.
 *
 * Throwing is the correct failure — far better than a silently dropped
 * centavo — but it means activating a rate can stop payouts for most orders.
 * `assertLedgerRepresentable` surfaces that per amount, before activation.
 */

import { TaxRefusal } from "./errors"
import { isExactInMinorUnits } from "./vat"
import type { PricingMode, RuledTaxPolicy, VatBreakdown } from "./types"

export class TaxNotRepresentable extends TaxRefusal {
  readonly amount_minor: number
  readonly rate_bps: number
  readonly pricing_mode: PricingMode
  constructor(
    amountMinor: number,
    rateBps: number,
    pricingMode: PricingMode,
    detail: string
  ) {
    super(
      "TaxNotRepresentable",
      "TAX_NOT_REPRESENTABLE",
      `VAT on ${amountMinor} minor units at ${rateBps} bps (${pricingMode}) is not ` +
        `a whole number of minor units — ${detail}. ` +
        `apps/api/src/lib/ubid-ledger/allocation.ts:94 calls toMinor() on the ` +
        `un-rounded upstream subtotal and tax_total and will throw ` +
        `MoneyPrecisionError for this line.`
    )
    this.amount_minor = amountMinor
    this.rate_bps = rateBps
    this.pricing_mode = pricingMode
  }
}

export class VatBreakdownBroken extends TaxRefusal {
  constructor(reason: string) {
    super(
      "VatBreakdownBroken",
      "VAT_BREAKDOWN_BROKEN",
      `VAT breakdown violates an invariant — ${reason}`
    )
  }
}

/**
 * net + vat === gross, exactly, with no residual centavo anywhere.
 *
 * Cheap to check and worth checking on every breakdown: a VAT split that does
 * not re-add to the amount charged is a reconciliation failure waiting for an
 * audit to find it.
 */
export const assertBreakdownCloses = (breakdown: VatBreakdown): VatBreakdown => {
  const { net_minor, vat_minor, gross_minor } = breakdown
  if (net_minor + vat_minor !== gross_minor) {
    throw new VatBreakdownBroken(
      `${net_minor} + ${vat_minor} = ${net_minor + vat_minor}, not ${gross_minor}`
    )
  }
  if (vat_minor < 0 !== gross_minor < 0 && vat_minor !== 0) {
    throw new VatBreakdownBroken(
      `VAT ${vat_minor} and gross ${gross_minor} have opposite signs`
    )
  }
  if (Math.abs(vat_minor) > Math.abs(gross_minor)) {
    throw new VatBreakdownBroken(
      `VAT ${vat_minor} exceeds the gross amount ${gross_minor}`
    )
  }
  return breakdown
}

/**
 * Whether upstream's un-rounded arithmetic on this amount stays inside the
 * centavo — i.e. whether the ledger will accept the line.
 *
 * This is NOT a check on this library's own output: `computeVat` always
 * returns whole minor units. It is a check on what Medusa will hand the ledger
 * for the same amount and rate.
 */
export const assertLedgerRepresentable = (
  amountMinor: number,
  rateBps: number,
  pricingMode: PricingMode
): void => {
  if (rateBps === 0) {
    return
  }
  if (!isExactInMinorUnits(amountMinor, rateBps, pricingMode)) {
    const detail =
      pricingMode === "INCLUSIVE"
        ? `gross x rate / (1 + rate) leaves a remainder, so upstream subtotal and tax_total both carry sub-centavo digits`
        : `net x rate leaves a remainder, so upstream tax_total carries sub-centavo digits`
    throw new TaxNotRepresentable(amountMinor, rateBps, pricingMode, detail)
  }
}

/** One amount's verdict, without throwing — for surveying a whole catalogue. */
export interface RepresentabilityVerdict {
  amount_minor: number
  representable: boolean
  reason: string | null
}

export const surveyRepresentability = (
  amountsMinor: number[],
  rateBps: number,
  pricingMode: PricingMode
): RepresentabilityVerdict[] =>
  amountsMinor.map((amount) => {
    try {
      assertLedgerRepresentable(amount, rateBps, pricingMode)
      return { amount_minor: amount, representable: true, reason: null }
    } catch (err) {
      return {
        amount_minor: amount,
        representable: false,
        reason: err instanceof Error ? err.message : String(err),
      }
    }
  })

/**
 * Which amount the FROZEN commission module will see as its base, given the
 * pricing mode. Reporting only — nothing here changes commission.
 *
 * `include_tax` is a per-commission-rate flag read at service.ts:212; when it
 * is set the base becomes subtotal + tax_total, which under inclusive pricing
 * returns the base to the gross amount.
 */
export const commissionBaseMinor = (
  breakdown: VatBreakdown,
  includeTax: boolean
): number => {
  const subtotal =
    breakdown.pricing_mode === "INCLUSIVE"
      ? breakdown.net_minor
      : breakdown.gross_minor - breakdown.vat_minor
  return includeTax ? subtotal + breakdown.vat_minor : subtotal
}

/**
 * The gate on activation: everything that must be true before a policy may be
 * allowed to charge real money. Returns the blocking reasons; empty means
 * nothing in the mechanism objects. It does not and cannot validate the
 * CONTENT of the rulings — only that they exist and are internally consistent.
 */
export const activationBlockers = (
  policy: RuledTaxPolicy,
  sampleAmountsMinor: number[]
): string[] => {
  const blockers: string[] = []

  if (policy.registration_state === "NOT_REGISTERED" && policy.rate_bps > 0) {
    blockers.push(
      `registration_state is NOT_REGISTERED but the rate is ${policy.rate_bps} bps: ` +
        `charging VAT without registration is a ruling the mechanism will not make for you`
    )
  }
  if (policy.registration_state === "NON_VAT" && policy.rate_bps > 0) {
    blockers.push(
      `registration_state is NON_VAT but the rate is ${policy.rate_bps} bps; ` +
        `a non-VAT taxpayer charges percentage tax, not VAT`
    )
  }
  if (policy.medusa_tax_region_id === null) {
    blockers.push(
      `no tax_region is linked, so @medusajs/tax returns [] for every address ` +
        `in this jurisdiction before any rate is consulted`
    )
  }

  const unrepresentable = surveyRepresentability(
    sampleAmountsMinor,
    policy.rate_bps,
    policy.pricing_mode
  ).filter((v) => !v.representable)

  if (unrepresentable.length > 0) {
    blockers.push(
      `${unrepresentable.length} of ${sampleAmountsMinor.length} sampled prices produce a ` +
        `sub-centavo VAT amount at ${policy.rate_bps} bps ${policy.pricing_mode}; ` +
        `ledger allocation will throw MoneyPrecisionError on each ` +
        `(first: ${unrepresentable[0].amount_minor} minor units)`
    )
  }

  return blockers
}
