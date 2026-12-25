/**
 * F-38 launch gate, applied at the point PH fixture prices are authored.
 *
 * The gate: a PHP price traces to a real seller-set price, or to a recorded FX
 * rate carrying its source and date. Never to a hardcoded multiplier. The live
 * database already holds 1,112 PHP prices at exactly 56.0000x their USD source,
 * and nothing here may add to that population.
 *
 * Enforcement is structural rather than advisory: a peso amount reaches a price
 * row only as a `SellerSetPrice`, whose `php` field is an authored integer and
 * whose basis names the person or stall that set it. There is no code path in
 * this directory that accepts a foreign amount and a rate, because the only
 * other admissible basis — `RECORDED_FX` — is declared, unused, and refused by
 * `assertSellerSet` until a rate with a source and a date exists to carry it.
 */

export interface SellerSetBasis {
  kind: "SELLER_SET"
  set_by: string
  reference: string
}

export interface RecordedFxBasis {
  kind: "RECORDED_FX"
  base_currency: string
  rate: number
  rate_source: string
  rate_date: string
}

export type PriceBasis = SellerSetBasis | RecordedFxBasis

export class PriceBasisRejected extends Error {
  constructor(detail: string) {
    super(`PHP price refused by the F-38 gate: ${detail}`)
    this.name = "PriceBasisRejected"
  }
}

export interface AuthoredPhpPrice {
  currency_code: "php"
  amount: number
  basis: PriceBasis
}

export function sellerSetPhp(
  amount: number,
  set_by: string,
  reference: string
): AuthoredPhpPrice {
  const price: AuthoredPhpPrice = {
    currency_code: "php",
    amount,
    basis: { kind: "SELLER_SET", set_by, reference },
  }
  assertSellerSet(price)
  return price
}

export function assertSellerSet(price: AuthoredPhpPrice): void {
  if (price.currency_code !== "php") {
    throw new PriceBasisRejected(
      `currency ${price.currency_code} is not php; this gate covers peso prices only`
    )
  }
  if (!Number.isInteger(price.amount) || price.amount <= 0) {
    throw new PriceBasisRejected(
      `${price.amount} is not a positive whole peso amount`
    )
  }
  if (price.basis.kind !== "SELLER_SET") {
    throw new PriceBasisRejected(
      `basis ${price.basis.kind} is not admissible for fixture supply; no FX rate with a source and a date has been recorded`
    )
  }
  if (!price.basis.set_by.trim() || !price.basis.reference.trim()) {
    throw new PriceBasisRejected(
      "a seller-set price must name who set it and what it references"
    )
  }
}

export interface ConstantRatioFinding {
  ratio: number
  matched: number
  total: number
  examples: Array<{ php: number; foreign: number }>
}

const SCALE = 10000
const quantise = (value: number) => Math.round(value * SCALE) / SCALE

/**
 * The F-38 signature: one ratio, zero variance, explaining every peso amount.
 *
 * Returns the offending ratio when a single constant explains every PHP amount
 * against some foreign amount, and null when no such constant exists. An empty
 * foreign set cannot produce a constant, which is the ordinary case for fixture
 * supply: a PH fixture product carries a peso price and no other currency, so
 * there is no source amount a multiplier could have been applied to.
 */
export function constantFxRatio(
  php: readonly number[],
  foreign: readonly number[]
): ConstantRatioFinding | null {
  if (php.length === 0 || foreign.length === 0) {
    return null
  }

  const distinctPhp = new Set(php)
  const candidates = new Map<
    number,
    { pesos: Set<number>; sources: Set<number> }
  >()
  for (const p of php) {
    for (const f of foreign) {
      if (f <= 0) {
        continue
      }
      const ratio = quantise(p / f)
      if (ratio <= 0) {
        continue
      }
      const seen = candidates.get(ratio) ?? {
        pesos: new Set<number>(),
        sources: new Set<number>(),
      }
      seen.pesos.add(p)
      seen.sources.add(f)
      candidates.set(ratio, seen)
    }
  }

  // A clone maps each peso amount to its own source amount, so the ratio must
  // be explained by at least as many distinct sources as there are distinct
  // peso amounts. Without that second condition a large foreign population
  // eventually supplies some divisor for every peso figure by coincidence, and
  // the detector would cry clone over prices nobody converted.
  for (const [ratio, seen] of candidates) {
    if (
      seen.pesos.size === distinctPhp.size &&
      seen.sources.size >= distinctPhp.size
    ) {
      const examples: Array<{ php: number; foreign: number }> = []
      for (const p of php) {
        const f = foreign.find((candidate) => quantise(p / candidate) === ratio)
        if (f !== undefined && examples.length < 3) {
          examples.push({ php: p, foreign: f })
        }
      }
      return { ratio, matched: seen.pesos.size, total: distinctPhp.size, examples }
    }
  }

  return null
}

export function describeRatio(finding: ConstantRatioFinding): string {
  const shown = finding.examples
    .map((e) => `${e.php} = ${finding.ratio} x ${e.foreign}`)
    .join("; ")
  return `every one of ${finding.total} peso amounts is ${finding.ratio}x a foreign amount (${shown})`
}
