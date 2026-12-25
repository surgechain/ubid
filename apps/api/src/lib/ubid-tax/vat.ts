/**
 * VAT arithmetic in integer minor units.
 *
 * No float ever holds a peso here. A rate is basis points (12% is 1200), an
 * amount is a signed integer count of centavos, and every division is done
 * with integer numerator and denominator so the rounding decision is a visible
 * branch rather than an IEEE-754 side effect.
 *
 * Upstream Medusa does this differently and that difference is the reason this
 * file exists: @medusajs/utils/dist/totals/tax/index.js multiplies a decimal
 * amount by `rate / 100` and keeps the full-precision result, so ₱99.99 at 12%
 * produces a tax_total of 11.9988 — four decimal places in a two-decimal
 * currency. See ./invariants.ts for what that does to the ledger.
 */

import { TaxRefusal } from "./errors"
import type { PricingMode, RoundingMode, VatBreakdown } from "./types"

/**
 * Reachable from the cart path: `assertLedgerRepresentable` calls
 * `isExactInMinorUnits`, which re-asserts the rate bounds on `policy.rate_bps`
 * as read from the database. A refusal, not a crash — see ./errors.ts.
 */
export class VatArithmeticError extends TaxRefusal {
  constructor(reason: string) {
    super(
      "VatArithmeticError",
      "VAT_ARITHMETIC_REFUSED",
      `VAT arithmetic refused — ${reason}`
    )
  }
}

const BPS_DENOMINATOR = 10_000

const assertIntegerMinor = (value: number, label: string): void => {
  if (!Number.isSafeInteger(value)) {
    throw new VatArithmeticError(
      `${label} must be a safe integer of minor units, received ${value}`
    )
  }
}

const assertRateBps = (rateBps: number): void => {
  if (!Number.isSafeInteger(rateBps)) {
    throw new VatArithmeticError(`rate must be integer basis points, received ${rateBps}`)
  }
  if (rateBps < 0 || rateBps > BPS_DENOMINATOR) {
    throw new VatArithmeticError(
      `rate ${rateBps} bps is outside 0–10000; a negative tax is a refund and a rate above 100% is a typo`
    )
  }
}

/**
 * Integer division with the rounding mode stated at the call site.
 *
 * Both arguments are integers and the result is an integer. The remainder is
 * compared against twice the divisor rather than converted to a fraction, so
 * the tie case is decided exactly instead of by a float comparison against 0.5.
 * Negative numerators round symmetrically about zero (HALF_UP on a credit note
 * rounds away from zero by the same magnitude it rounded up on the invoice),
 * so reversing a line reverses the rounding with it.
 */
export const divRound = (
  numerator: number,
  denominator: number,
  mode: RoundingMode
): number => {
  assertIntegerMinor(numerator, "numerator")
  if (!Number.isSafeInteger(denominator) || denominator <= 0) {
    throw new VatArithmeticError(`denominator must be a positive integer, received ${denominator}`)
  }

  const sign = numerator < 0 ? -1 : 1
  const magnitude = Math.abs(numerator)
  const quotient = Math.floor(magnitude / denominator)
  const remainder = magnitude - quotient * denominator
  const twiceRemainder = remainder * 2

  let rounded = quotient
  if (twiceRemainder > denominator) {
    rounded = quotient + 1
  } else if (twiceRemainder === denominator) {
    rounded = mode === "HALF_UP" ? quotient + 1 : quotient + (quotient % 2)
  }

  const result = sign * rounded
  assertIntegerMinor(result, "result")
  return result
}

/**
 * VAT added on top of a net price. `gross = net + round(net * r)`.
 *
 * This is EXCLUSIVE pricing: the buyer is shown ₱100.00 and charged ₱112.00.
 */
export const vatOnNet = (
  netMinor: number,
  rateBps: number,
  currencyCode: string,
  rounding: RoundingMode
): VatBreakdown => {
  assertIntegerMinor(netMinor, "net")
  assertRateBps(rateBps)
  const vat = divRound(netMinor * rateBps, BPS_DENOMINATOR, rounding)
  return {
    net_minor: netMinor,
    vat_minor: vat,
    gross_minor: netMinor + vat,
    rate_bps: rateBps,
    pricing_mode: "EXCLUSIVE",
    rounding,
    currency_code: currencyCode.toLowerCase(),
  }
}

/**
 * VAT extracted from a gross price. `vat = round(gross * r / (1 + r))`, and
 * `net = gross - vat`.
 *
 * This is INCLUSIVE pricing: the buyer is shown ₱112.00 and the ₱12.00 inside
 * it is the VAT. Net is derived by SUBTRACTION rather than by its own rounded
 * division, which is what makes `net + vat === gross` hold exactly. Rounding
 * both halves independently would leave a residual centavo that reconciles
 * against nothing.
 */
export const vatInGross = (
  grossMinor: number,
  rateBps: number,
  currencyCode: string,
  rounding: RoundingMode
): VatBreakdown => {
  assertIntegerMinor(grossMinor, "gross")
  assertRateBps(rateBps)
  const vat = divRound(
    grossMinor * rateBps,
    BPS_DENOMINATOR + rateBps,
    rounding
  )
  return {
    net_minor: grossMinor - vat,
    vat_minor: vat,
    gross_minor: grossMinor,
    rate_bps: rateBps,
    pricing_mode: "INCLUSIVE",
    rounding,
    currency_code: currencyCode.toLowerCase(),
  }
}

/**
 * The mode-driven entry point. There is no default mode and no default rate:
 * both come from a ruled policy, because a VAT calculation that can be reached
 * without a ruling is a VAT calculation that will eventually run without one.
 */
export const computeVat = (
  amountMinor: number,
  rateBps: number,
  pricingMode: PricingMode,
  currencyCode: string,
  rounding: RoundingMode
): VatBreakdown =>
  pricingMode === "INCLUSIVE"
    ? vatInGross(amountMinor, rateBps, currencyCode, rounding)
    : vatOnNet(amountMinor, rateBps, currencyCode, rounding)

/**
 * Whether the exact VAT on this amount needs no rounding at all.
 *
 * Used by the invariants to tell a line that is merely rounded from a line
 * that upstream will hand to the ledger as a fractional centavo.
 */
export const isExactInMinorUnits = (
  amountMinor: number,
  rateBps: number,
  pricingMode: PricingMode
): boolean => {
  assertIntegerMinor(amountMinor, "amount")
  assertRateBps(rateBps)
  const denominator =
    pricingMode === "INCLUSIVE" ? BPS_DENOMINATOR + rateBps : BPS_DENOMINATOR
  return (amountMinor * rateBps) % denominator === 0
}
