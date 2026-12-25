/**
 * F-38 · The detector.
 *
 * REUSED, not reinvented: the ratio test is
 * `constantFxRatio` / `describeRatio` from
 * apps/api/src/scripts/ph-supply/pricing.ts, written for the PH fixture
 * generator. Its two-condition rule is the part worth reusing — a ratio
 * counts only when it explains EVERY distinct peso amount AND is explained by
 * at least as many distinct source amounts, because without that second
 * condition a large foreign population eventually supplies some divisor for
 * every peso figure by coincidence and the detector cries clone over prices
 * nobody converted. Rebuilding that reasoning here would have produced a
 * second, differently-wrong detector.
 *
 * What is added on top is the part a fixture generator never needed: the live
 * data is not one homogeneous set. So the same test is run over partitions —
 * the whole catalogue, each seller, each category — and a second, PAIRED arm
 * runs over actual (peso price, same-price_set source price) pairs, which can
 * see a ratio shared by a SUBSET of a partition. The set-level arm cannot:
 * `constantFxRatio` requires one constant to explain every amount in the set,
 * so one authored price mixed into a converted population silences it.
 *
 * ⚠️ WHAT THIS CANNOT CATCH — stated plainly, because a detector trusted
 * beyond its reach is worse than none:
 *   * A multiplier applied OUTSIDE the database. If the USD source row was
 *     never inserted, or was deleted, there is no pair and no ratio. The only
 *     thing that catches that is the provenance record being absent → UNKNOWN.
 *   * A jittered multiplier: 56x then rounded to a .99 ending, or a per-price
 *     nudge. Quantisation at 1e-4 is exact by design; a ratio set of
 *     55.98/56.01/56.00 is three ratios, not one, and each bucket falls under
 *     MIN_PRICES.
 *   * A per-price multiplier (every price its own rate) — that is arithmetically
 *     indistinguishable from authored prices.
 *   * A ratio that happens to equal the true market rate. The shape of an
 *     honest conversion and a hardcoded one is IDENTICAL in the amounts; only
 *     the provenance record separates them. The detector reports shape, the
 *     provenance record reports fact, and the launch assertion needs both.
 *   * A group smaller than MIN_PRICES, including a two-price "population".
 * A per-seller or per-category ratio is caught ONLY because the partitions are
 * enumerated below; a ratio confined to any grouping NOT enumerated here (one
 * collection, one import batch, one date range) is visible to the paired arm
 * only, and then only if its bucket clears MIN_PRICES.
 */

import {
  constantFxRatio,
  describeRatio,
} from "../../scripts/ph-supply/pricing"

import {
  probeObjects,
  readCurrencyPairs,
  readOrphanedProvenance,
  readPhpPrices,
  type SqlRunner,
} from "./sql"
import type {
  CurrencyPair,
  DetectorReport,
  MultiplierFinding,
  PhpPriceRow,
  ProvenanceState,
  UnprovenancedFinding,
} from "./types"

/** Same quantisation as ph-supply/pricing: four decimal places, exact. */
const SCALE = 10000
const quantise = (value: number) => Math.round(value * SCALE) / SCALE

/**
 * Fewer prices than this is a coincidence, not a population. Three is low on
 * purpose: the gate's job is to raise a question, and a false positive costs
 * someone a look at three prices, while a false negative ships invented money.
 */
export const MIN_PRICES = 3

/**
 * Signatures already ruled on, so a report names them instead of describing
 * them again. The live one, re-probed 2026-12-25: 1,112 of 1,214 live peso
 * prices at exactly 56.0000x a USD price in the same price set, one distinct
 * ratio, zero variance.
 */
export const KNOWN_SIGNATURES: ReadonlyArray<{
  ratio: number
  source_currency: string
  name: string
}> = [
  {
    ratio: 56,
    source_currency: "usd",
    name: "F-38 · the 2026-09-02 USD->PHP clone at 56.0000x (ops/migrations/2026-09-02-php-offer-price-rules.sql)",
  },
]

export function nameSignature(
  ratio: number,
  sourceCurrency: string
): string | null {
  const hit = KNOWN_SIGNATURES.find(
    (s) =>
      quantise(s.ratio) === quantise(ratio) &&
      s.source_currency === sourceCurrency
  )
  return hit ? hit.name : null
}

/**
 * Is this pair's arithmetic accounted for by the price's OWN provenance
 * record? Only when the price is FX_CONVERTED, from this very currency, at
 * exactly this rate. Anything else — UNKNOWN, seller-set, a different rate, a
 * different base — leaves the ratio unexplained, and an unexplained constant
 * ratio is the thing the ruling calls a multiplier.
 */
export function ratioExplainedByRecord(
  pair: CurrencyPair,
  ratio: number
): boolean {
  return (
    pair.basis === "FX_CONVERTED" &&
    pair.recorded_base_currency === pair.source_currency &&
    pair.recorded_rate !== null &&
    quantise(pair.recorded_rate) === quantise(ratio)
  )
}

interface Partition {
  scope: string
  scope_id: string | null
}

const partitionsFor = (pairs: readonly CurrencyPair[]): Partition[] => {
  const out: Partition[] = [{ scope: "GLOBAL", scope_id: null }]
  const sellers = new Set<string>()
  const categories = new Set<string>()
  for (const p of pairs) {
    if (p.seller_id) sellers.add(p.seller_id)
    if (p.category_id) categories.add(p.category_id)
  }
  for (const id of [...sellers].sort()) out.push({ scope: "SELLER", scope_id: id })
  for (const id of [...categories].sort())
    out.push({ scope: "CATEGORY", scope_id: id })
  return out
}

const inPartition = (pair: CurrencyPair, part: Partition): boolean => {
  if (part.scope === "GLOBAL") return true
  if (part.scope === "SELLER") return pair.seller_id === part.scope_id
  return pair.category_id === part.scope_id
}

/**
 * ARM A — paired. Buckets real (peso, source) pairs by their quantised ratio.
 * Sees a constant ratio shared by a SUBSET of a partition, which is the shape
 * a per-seller or per-category multiplier actually has once authored prices
 * sit beside converted ones.
 */
function pairedFindings(
  pairs: readonly CurrencyPair[],
  part: Partition
): MultiplierFinding[] {
  const mine = pairs.filter((p) => inPartition(p, part))
  if (mine.length === 0) return []

  const byCurrency = new Map<string, CurrencyPair[]>()
  for (const p of mine) {
    const list = byCurrency.get(p.source_currency) ?? []
    list.push(p)
    byCurrency.set(p.source_currency, list)
  }

  const findings: MultiplierFinding[] = []
  for (const [currency, group] of byCurrency) {
    const pricesInGroup = new Set(group.map((p) => p.price_id)).size
    const buckets = new Map<
      number,
      {
        priceIds: Set<string>
        pesos: Set<number>
        sources: Set<number>
        visible: Set<string>
        unexplained: Set<string>
        visibleUnexplained: Set<string>
        examples: CurrencyPair[]
      }
    >()

    for (const pair of group) {
      if (pair.source_amount <= 0) continue
      const ratio = quantise(pair.php_amount / pair.source_amount)
      if (!Number.isFinite(ratio) || ratio <= 0) continue
      const bucket = buckets.get(ratio) ?? {
        priceIds: new Set<string>(),
        pesos: new Set<number>(),
        sources: new Set<number>(),
        visible: new Set<string>(),
        unexplained: new Set<string>(),
        visibleUnexplained: new Set<string>(),
        examples: [],
      }
      bucket.priceIds.add(pair.price_id)
      bucket.pesos.add(pair.php_amount)
      bucket.sources.add(pair.source_amount)
      if (pair.buyer_visible) bucket.visible.add(pair.price_id)
      if (!ratioExplainedByRecord(pair, ratio)) {
        bucket.unexplained.add(pair.price_id)
        if (pair.buyer_visible) bucket.visibleUnexplained.add(pair.price_id)
      }
      if (bucket.examples.length < 3) bucket.examples.push(pair)
      buckets.set(ratio, bucket)
    }

    for (const [ratio, bucket] of buckets) {
      // The ph-supply second condition, carried over: a clone maps each peso
      // amount to its OWN source amount. A bucket where many pesos divide into
      // one source amount is a coincidence of a repeated figure, not a rate.
      if (bucket.priceIds.size < MIN_PRICES) continue
      if (bucket.pesos.size < MIN_PRICES) continue
      if (bucket.sources.size < bucket.pesos.size) continue

      const named = nameSignature(ratio, currency)
      findings.push({
        kind: "PAIRED_CONSTANT_RATIO",
        scope: part.scope,
        scope_id: part.scope_id,
        source_currency: currency,
        ratio,
        prices: bucket.priceIds.size,
        sources: bucket.sources.size,
        coverage: bucket.priceIds.size / pricesInGroup,
        buyer_visible_prices: bucket.visible.size,
        unexplained_prices: bucket.unexplained.size,
        buyer_visible_unexplained: bucket.visibleUnexplained.size,
        examples: bucket.examples.map((e) => ({
          php: e.php_amount,
          source: e.source_amount,
          price_id: e.price_id,
        })),
        description:
          `${bucket.priceIds.size} peso price(s) in ${part.scope}` +
          `${part.scope_id ? ` ${part.scope_id}` : ""} are exactly ${ratio}x a ` +
          `${currency} amount in the same price set ` +
          `(${bucket.examples
            .map((e) => `${e.php_amount} = ${ratio} x ${e.source_amount}`)
            .join("; ")})` +
          (named ? ` — this is ${named}` : ""),
      })
    }
  }
  return findings
}

/**
 * ARM B — set level. The ph-supply test verbatim: does ONE constant explain
 * every distinct peso amount in this partition against the foreign amounts
 * present? Strict, and deliberately so; it fires where no pairing exists.
 */
function setFindings(
  pairs: readonly CurrencyPair[],
  part: Partition
): MultiplierFinding[] {
  const mine = pairs.filter((p) => inPartition(p, part))
  if (mine.length === 0) return []

  const findings: MultiplierFinding[] = []
  const currencies = new Set(mine.map((p) => p.source_currency))
  for (const cur of currencies) {
    const group = mine.filter((p) => p.source_currency === cur)
    const php = [...new Set(group.map((p) => p.php_amount))]
    const foreign = [...new Set(group.map((p) => p.source_amount))]
    if (php.length < MIN_PRICES) continue

    const finding = constantFxRatio(php, foreign)
    if (!finding) continue

    const named = nameSignature(finding.ratio, cur)
    const visible = new Set(
      group.filter((p) => p.buyer_visible).map((p) => p.price_id)
    )
    const unexplainedPairs = group.filter(
      (p) => !ratioExplainedByRecord(p, finding.ratio)
    )
    const unexplained = new Set(unexplainedPairs.map((p) => p.price_id))
    const visibleUnexplained = new Set(
      unexplainedPairs.filter((p) => p.buyer_visible).map((p) => p.price_id)
    )
    findings.push({
      kind: "SET_CONSTANT_RATIO",
      scope: part.scope,
      scope_id: part.scope_id,
      source_currency: cur,
      ratio: finding.ratio,
      prices: new Set(group.map((p) => p.price_id)).size,
      sources: foreign.length,
      coverage: 1,
      buyer_visible_prices: visible.size,
      unexplained_prices: unexplained.size,
      buyer_visible_unexplained: visibleUnexplained.size,
      examples: finding.examples.map((e) => ({ php: e.php, source: e.foreign })),
      description:
        `in ${part.scope}${part.scope_id ? ` ${part.scope_id}` : ""} against ${cur}: ` +
        describeRatio(finding) +
        (named ? ` — this is ${named}` : ""),
    })
  }
  return findings
}

const emptyByBasis = (): Record<ProvenanceState, number> => ({
  SELLER_SET: 0,
  FX_CONVERTED: 0,
  UNKNOWN: 0,
})

/**
 * Analyse rows already read. Separated from the reading so the same analysis
 * can be exercised on constructed populations without a database.
 */
export function analyse(
  prices: readonly PhpPriceRow[],
  pairs: readonly CurrencyPair[],
  orphaned: readonly string[] = []
): DetectorReport {
  const by_basis = emptyByBasis()
  const unprovenanced: UnprovenancedFinding[] = []
  for (const row of prices) {
    by_basis[row.basis] = (by_basis[row.basis] ?? 0) + 1
    if (row.basis === "UNKNOWN") {
      unprovenanced.push({
        price_id: row.price_id,
        amount: row.amount,
        offer_id: row.offer_id,
        seller_id: row.seller_id,
        buyer_visible: row.buyer_visible,
      })
    }
  }

  const multipliers: MultiplierFinding[] = []
  for (const part of partitionsFor(pairs)) {
    multipliers.push(...pairedFindings(pairs, part))
    multipliers.push(...setFindings(pairs, part))
  }
  multipliers.sort(
    (a, b) =>
      b.buyer_visible_unexplained - a.buyer_visible_unexplained ||
      b.unexplained_prices - a.unexplained_prices ||
      b.prices - a.prices
  )

  return {
    probed: true,
    php_prices: prices.length,
    buyer_visible_php_prices: prices.filter((p) => p.buyer_visible).length,
    by_basis,
    unprovenanced,
    multipliers,
    orphaned_provenance: [...orphaned],
  }
}

export const UNPROBED: DetectorReport = {
  probed: false,
  php_prices: 0,
  buyer_visible_php_prices: 0,
  by_basis: emptyByBasis(),
  unprovenanced: [],
  multipliers: [],
  orphaned_provenance: [],
}

/** Read the live data and analyse it. Read-only throughout. */
export async function detect(db: SqlRunner): Promise<DetectorReport> {
  const { absent } = await probeObjects(db)
  if (absent.length > 0) {
    return { ...UNPROBED, probed: false }
  }
  // Sequential on purpose: a single pg.Client serialises queries anyway, and
  // issuing them concurrently on one connection is deprecated in pg 9.
  const prices = await readPhpPrices(db)
  const pairs = await readCurrencyPairs(db)
  const orphaned = await readOrphanedProvenance(db)
  return analyse(prices, pairs, orphaned)
}
