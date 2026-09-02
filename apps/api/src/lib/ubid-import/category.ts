import { id as newId } from "./repo"

/**
 * Canonical category mapping.
 *
 * An external source says "Mobile & Gadgets"; uBid has a department tree of its
 * own (ADR-003). This resolves the one to the other, and it obeys the same
 * discipline as the product matcher: it proposes, it explains itself, and it
 * never decides silently.
 *
 * Two rules it can never break:
 *
 * 1. It never creates a category. An importing merchant cannot invent a uBid
 *    department, however confident their own taxonomy is.
 * 2. It never reclassifies an existing canonical product. A category is only
 *    ever attached to a product this import is creating; a product that already
 *    exists keeps the category uBid gave it, whatever the source calls it.
 */

export type CategoryState = "mapped" | "needs_review" | "unmapped" | "not_required"

export interface CategoryResolution {
  state: CategoryState
  category_id: string | null
  category_name: string | null
  confidence: number
  method: string
  evidence: Record<string, unknown>
}

/** Confidence at or above this is taken without asking the seller. */
export const CATEGORY_AUTO = 0.9
/** Below this there is nothing worth proposing, so the row is simply unmapped. */
export const CATEGORY_PROPOSE = 0.45

export const categoryKey = (s: string | null | undefined): string =>
  (s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()

const tokens = (s: string) => new Set(categoryKey(s).split(" ").filter((t) => t.length > 1))

const overlap = (a: string, b: string): number => {
  const A = tokens(a), B = tokens(b)
  if (!A.size || !B.size) return 0
  let hit = 0
  A.forEach((t) => { if (B.has(t)) hit++ })
  return hit / Math.max(A.size, B.size)
}

type Cat = { id: string; name: string; handle: string; parent_category_id: string | null }

const liveCategories = async (knex: any): Promise<Cat[]> => {
  const { rows } = await knex.raw(
    `SELECT id, name, handle, parent_category_id
       FROM product_category
      WHERE deleted_at IS NULL AND is_active = true AND is_internal = false`
  )
  return rows
}

/**
 * Resolve one external category string to a uBid category.
 *
 * Order of trust: this seller's own remembered choice, then a marketplace-wide
 * default, then an exact name or handle, then a similar name. Anything weaker
 * than that is left unmapped for a human rather than guessed at.
 */
export const resolveCategory = async (
  knex: any,
  { sourceKind, sellerId, external }: { sourceKind: string; sellerId: string; external: string | null }
): Promise<CategoryResolution> => {
  const key = categoryKey(external)
  const none = (why: string): CategoryResolution => ({
    state: "unmapped", category_id: null, category_name: null,
    confidence: 0, method: "none", evidence: { external, reason: why },
  })
  if (!key) return none("the source gave no category")

  const cats = await liveCategories(knex)
  const byId = new Map(cats.map((c) => [c.id, c]))

  // 1 + 2. A remembered decision. The seller's own beats the marketplace default.
  const { rows: remembered } = await knex.raw(
    `SELECT category_id, seller_id FROM ubid_category_map
      WHERE source_kind = :k AND external_key = :e
        AND (seller_id = :s OR seller_id IS NULL)
      ORDER BY (seller_id IS NULL)   -- the seller's own row sorts first
      LIMIT 1`,
    { k: sourceKind, e: key, s: sellerId }
  )
  const hit = remembered[0]
  if (hit && byId.has(hit.category_id)) {
    const c = byId.get(hit.category_id)!
    return {
      state: "mapped", category_id: c.id, category_name: c.name,
      confidence: hit.seller_id ? 1 : 0.98,
      method: hit.seller_id ? "remembered_by_seller" : "marketplace_default",
      evidence: { external, matched: c.name, note: hit.seller_id
        ? "you mapped this category before" : "uBid maps this category by default" },
    }
  }

  // 3. An exact name or handle in the tree.
  const exact = cats.find((c) => categoryKey(c.name) === key || categoryKey(c.handle) === key)
  if (exact) {
    return {
      state: "mapped", category_id: exact.id, category_name: exact.name,
      confidence: 0.95, method: "exact_name",
      evidence: { external, matched: exact.name, note: "the name matches a uBid category exactly" },
    }
  }

  // 4. The closest name, proposed rather than taken.
  const scored = cats
    .map((c) => ({ c, s: Math.max(overlap(c.name, key), overlap(c.handle, key)) }))
    .filter((x) => x.s >= CATEGORY_PROPOSE)
    .sort((a, b) => b.s - a.s)

  if (!scored.length) return none("no uBid category resembles it")

  const best = scored[0]
  const confidence = Number(Math.min(best.s, 0.85).toFixed(3))
  return {
    // A resemblance is never enough to take by itself: the ceiling of 0.85 sits
    // below CATEGORY_AUTO on purpose, so a name match always asks first.
    state: confidence >= CATEGORY_AUTO ? "mapped" : "needs_review",
    category_id: best.c.id,
    category_name: best.c.name,
    confidence,
    method: "similar_name",
    evidence: {
      external,
      matched: best.c.name,
      alternatives: scored.slice(1, 4).map((x) => x.c.name),
      note: "this looks close, but uBid will not file it without you",
    },
  }
}

/**
 * Remember a seller's decision so their next import resolves it without asking.
 * Scoped to the seller: one merchant's idea of "Accessories" is not another's.
 */
export const rememberCategory = async (
  knex: any,
  { sourceKind, sellerId, external, categoryId, decidedBy }:
  { sourceKind: string; sellerId: string; external: string | null; categoryId: string; decidedBy: string | null }
) => {
  const key = categoryKey(external)
  if (!key) return
  await knex.raw(
    `INSERT INTO ubid_category_map (id, source_kind, seller_id, external_key, category_id, confidence, decided_by)
     VALUES (:id, :k, :s, :e, :c, 1, :by)
     ON CONFLICT (source_kind, COALESCE(seller_id, ''), external_key)
     DO UPDATE SET category_id = EXCLUDED.category_id, confidence = 1,
                   decided_by = EXCLUDED.decided_by, updated_at = now()`,
    { id: newId("uicat"), k: sourceKind, s: sellerId, e: key, c: categoryId, by: decidedBy }
  )
}
