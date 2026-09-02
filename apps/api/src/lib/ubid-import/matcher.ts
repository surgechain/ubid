import type { MatchCandidate, MatchResult, NormalisedItem } from "./types"

/**
 * Canonical matcher — SHADOW MODE.
 *
 * Returns ranked candidates with evidence. It never writes and never decides
 * publication. Thresholds below are *labels for review*, not production
 * auto-publish gates: with 50 seeded products in one category there is no
 * labelled set to fit against, so committing anything on confidence alone would
 * be a guess wearing a number. Every commit in the Golden Slice is authorised by
 * a human decision; these scores exist to build the labelled set that will
 * later justify real thresholds.
 */
const AUTO = 0.9      // would-be auto band — recorded, not acted on
const REVIEW = 0.55   // below this, propose a new product
const AMBIGUITY_GAP = 0.06

export interface MatcherDeps {
  /** variants carrying this GTIN on the variant or on any offer */
  byGtin: (gtin: string) => Promise<Array<{ variant_id: string; product_id: string; source: string }>>
  /** this seller previously mapped this SKU to a variant */
  bySellerSku: (sellerId: string, sku: string) => Promise<Array<{ variant_id: string; product_id: string }>>
  /** loose title/brand lookup */
  byTitle: (title: string) => Promise<Array<{ variant_id: string; product_id: string; title: string; variant_title: string | null }>>
}

const normTitle = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim()

const tokenOverlap = (a: string, b: string): number => {
  const A = new Set(normTitle(a).split(" ").filter((t) => t.length > 2))
  const B = new Set(normTitle(b).split(" ").filter((t) => t.length > 2))
  if (!A.size || !B.size) return 0
  let hit = 0
  A.forEach((t) => { if (B.has(t)) hit++ })
  return hit / Math.max(A.size, B.size)
}

export const match = async (
  item: NormalisedItem,
  sellerId: string,
  deps: MatcherDeps
): Promise<MatchResult> => {
  const candidates: MatchCandidate[] = []
  const evidence: Record<string, unknown> = {}

  // 1. GTIN — decisive when present and valid (validity already checked upstream)
  if (item.gtin) {
    const hits = await deps.byGtin(item.gtin)
    evidence.gtin_lookup = { gtin: item.gtin, hits: hits.length }
    hits.forEach((h) =>
      candidates.push({
        variant_id: h.variant_id, product_id: h.product_id,
        score: 0.98, method: "gtin",
        evidence: { gtin: item.gtin, matched_on: h.source },
      })
    )
  } else {
    evidence.gtin_lookup = "no valid gtin on the row"
  }

  // 2. This seller's own SKU history — cheap, and makes re-imports converge
  if (!candidates.length && item.sku) {
    const hits = await deps.bySellerSku(sellerId, item.sku)
    evidence.seller_sku_lookup = { sku: item.sku, hits: hits.length }
    hits.forEach((h) =>
      candidates.push({
        variant_id: h.variant_id, product_id: h.product_id,
        score: 0.95, method: "seller_sku",
        evidence: { sku: item.sku, note: "this seller already lists this sku against this variant" },
      })
    )
  }

  // 3. Title — never on its own authority, and capped well below the GTIN band
  if (!candidates.length && item.title) {
    const hits = await deps.byTitle(item.title)
    const scored = hits
      .map((h) => {
        const t = tokenOverlap(item.title!, h.title)
        const v = item.variant_title && h.variant_title
          ? tokenOverlap(item.variant_title, h.variant_title) : 0
        // title alone tops out at 0.80: enough to propose, never enough to be sure
        const score = Math.min(0.8, t * 0.7 + v * 0.25)
        return { h, t, v, score }
      })
      .filter((x) => x.score >= 0.35)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
    evidence.title_lookup = { title: item.title, considered: hits.length, kept: scored.length }
    scored.forEach((x) =>
      candidates.push({
        variant_id: x.h.variant_id, product_id: x.h.product_id,
        score: Number(x.score.toFixed(3)), method: "title",
        evidence: { title_overlap: Number(x.t.toFixed(3)), variant_overlap: Number(x.v.toFixed(3)), against: x.h.title },
      })
    )
  }

  // One variant reached by two routes (its own EAN and an existing offer's EAN)
  // is a single candidate found twice, not two competing candidates. Without
  // this dedupe every clean GTIN hit is reported as ambiguous and the review
  // queue fills with work that does not exist.
  const byVariant = new Map<string, MatchCandidate>()
  for (const c of candidates) {
    const prev = byVariant.get(c.variant_id)
    if (!prev || c.score > prev.score) byVariant.set(c.variant_id, c)
  }
  const deduped = Array.from(byVariant.values()).sort((a, b) => b.score - a.score)
  candidates.length = 0
  candidates.push(...deduped)

  const best = candidates[0] ?? null
  const second = candidates[1] ?? null

  let state: MatchResult["state"]
  if (!best || best.score < REVIEW) {
    state = "PROPOSED_NEW"
  } else if (second && best.score - second.score < AMBIGUITY_GAP) {
    // two candidates too close to separate — a human decides, never the machine
    state = "AMBIGUOUS"
  } else if (best.score >= AUTO) {
    state = "PROPOSED_MATCH"
  } else {
    state = "AMBIGUOUS"
  }

  return {
    state,
    best,
    candidates,
    confidence: best ? best.score : 0,
    method: best ? best.method : "none",
    evidence: {
      ...evidence,
      thresholds: { auto: AUTO, review: REVIEW, ambiguity_gap: AMBIGUITY_GAP },
      shadow_mode: true,
      note: "confidence is recorded for later threshold calibration; it does not authorise publication",
    },
  }
}
