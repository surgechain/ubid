/**
 * Exact conversion between Medusa's decimal major units and the ledger's
 * integer minor units.
 *
 * Medusa stores money as a decimal (₱1234.56). The ledger stores a signed
 * integer count of minor units (123456). Every conversion between the two is a
 * chance to lose a centavo, so there is exactly one place it happens and it
 * refuses rather than rounds when the input cannot be represented.
 *
 * `Number(x) * 100` is not good enough: 19.99 * 100 is 1998.9999999999998 in
 * IEEE-754, and `Math.round` would paper over that for one value while a
 * different value silently loses money. The conversion is done on the DECIMAL
 * STRING instead, so no float ever holds the amount.
 */

/** Minor units per major unit. Currencies here are all 2-decimal. */
const EXPONENT: Record<string, number> = {
  php: 2,
  usd: 2,
  eur: 2,
}

export class MoneyPrecisionError extends Error {}

export const minorExponent = (currencyCode: string): number => {
  const exp = EXPONENT[currencyCode.toLowerCase()]
  if (exp === undefined) {
    // Refusing an unknown currency is the point: silently assuming 2 decimals
    // would be wrong for JPY (0) and KWD (3), and wrong by a factor of 100.
    throw new MoneyPrecisionError(
      `Unknown currency '${currencyCode}': its minor-unit exponent must be declared before money can be recorded in it.`
    )
  }
  return exp
}

/**
 * Convert a Medusa amount to signed minor units, exactly.
 *
 * Accepts a string, a bigint-ish decimal, or a number. Throws if the value
 * carries more precision than the currency can hold, rather than rounding it
 * away -- a fractional centavo in an accounting path is a bug upstream, and
 * hiding it here is how rounding remainders become unexplainable.
 */
export const toMinor = (
  amount: string | number | bigint | { toString(): string },
  currencyCode: string
): number => {
  const exp = minorExponent(currencyCode)
  const raw = typeof amount === "string" ? amount.trim() : String(amount)

  if (!/^-?\d+(\.\d+)?$/.test(raw)) {
    throw new MoneyPrecisionError(`Not a decimal amount: '${raw}'`)
  }

  const negative = raw.startsWith("-")
  const [whole, fraction = ""] = raw.replace(/^-/, "").split(".")

  if (fraction.length > exp) {
    // Trailing zeros beyond the exponent are harmless; real digits are not.
    const excess = fraction.slice(exp)
    if (/[^0]/.test(excess)) {
      throw new MoneyPrecisionError(
        `${raw} ${currencyCode.toUpperCase()} carries more precision than the currency holds (${exp} minor digits). Refusing to round money.`
      )
    }
  }

  const padded = (fraction + "0".repeat(exp)).slice(0, exp)
  const minor = Number(`${whole}${padded}`)

  if (!Number.isSafeInteger(minor)) {
    throw new MoneyPrecisionError(`${raw} ${currencyCode} exceeds safe integer range in minor units`)
  }

  return negative ? -minor : minor
}

/** Minor units back to a decimal string, for display and for API responses. */
export const fromMinor = (minor: number, currencyCode: string): string => {
  const exp = minorExponent(currencyCode)
  if (!Number.isSafeInteger(minor)) {
    throw new MoneyPrecisionError(`${minor} is not a safe integer of minor units`)
  }
  const negative = minor < 0
  const digits = String(Math.abs(minor)).padStart(exp + 1, "0")
  const whole = digits.slice(0, digits.length - exp)
  const fraction = exp > 0 ? `.${digits.slice(digits.length - exp)}` : ""
  return `${negative ? "-" : ""}${whole}${fraction}`
}

export const sumMinor = (values: number[]): number =>
  values.reduce((acc, v) => {
    if (!Number.isSafeInteger(v)) {
      throw new MoneyPrecisionError(`${v} is not a safe integer of minor units`)
    }
    return acc + v
  }, 0)
