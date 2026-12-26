/**
 * Relevance for the "Similar items" rail on a product page.
 *
 * Every function here is pure so it can be unit-tested: the storefront test
 * runner is `testEnvironment: "node"` with no DOM, so logic that matters must
 * live outside the component.
 *
 * What the catalogue actually offers as a relevance signal, measured on
 * 2026-12-26 against the live database (180 published products):
 *
 *   categories   180/180 products   <- the only broad signal we have
 *   tags           0/180
 *   type           0/180
 *   collection     0/180
 *   brand        no such field anywhere in the product payload
 *
 * So the ranking is built on the category tree plus price proximity. The
 * tag/type/collection terms below are still scored because reading those
 * fields costs nothing and they start working the day the data lands; today
 * they contribute exactly zero. They are not a substitute for the owner
 * deciding to populate brand/tag data.
 *
 * The category tree is deep and its leaves are small (e.g.
 * Fashion > Shoes > Sneakers > Retro holds 3 products). Matching only the
 * leaf category would show two cards, so relevance widens outward one
 * ancestor at a time and stops as soon as it has enough.
 */

export type CategoryNode = {
  id: string
  name: string
  handle: string
  parent_category_id?: string | null
}

export type SimilarCandidate = {
  id: string
  handle?: string | null
  title?: string | null
  categoryIds: string[]
  tagIds?: string[]
  typeId?: string | null
  collectionId?: string | null
  /** Cheapest price in minor units, or null when the product has no price. */
  priceMinor: number | null
  /** False when nothing on the product can currently be bought. */
  purchasable: boolean
}

export const SIMILAR_MIN = 8
export const SIMILAR_MAX = 12

/**
 * The chain from a category up to its root, nearest first.
 * A cycle in `parent_category_id` would otherwise hang the render, so the walk
 * is bounded by the number of known categories and remembers where it has been.
 */
export const ancestorChain = (
  categoryId: string,
  byId: Map<string, CategoryNode>
): CategoryNode[] => {
  const chain: CategoryNode[] = []
  const seen = new Set<string>()
  let current = byId.get(categoryId)

  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    chain.push(current)
    const parentId = current.parent_category_id
    current = parentId ? byId.get(parentId) : undefined
  }

  return chain
}

/** Every category id at or beneath `rootId`. */
export const subtreeIds = (
  rootId: string,
  byId: Map<string, CategoryNode>
): string[] => {
  const childrenOf = new Map<string, string[]>()
  for (const node of byId.values()) {
    if (!node.parent_category_id) continue
    const siblings = childrenOf.get(node.parent_category_id) ?? []
    siblings.push(node.id)
    childrenOf.set(node.parent_category_id, siblings)
  }

  const out: string[] = []
  const seen = new Set<string>()
  const stack = [rootId]

  while (stack.length) {
    const id = stack.pop() as string
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
    stack.push(...(childrenOf.get(id) ?? []))
  }

  return out
}

/**
 * Widening rings of category ids, tightest first: the product's own category,
 * then its parent's whole subtree, then its grandparent's, up to the root.
 * Each ring is a superset of the one before it; `selectSimilar` dedupes, so a
 * product already taken by a tighter ring is never shown twice.
 */
/**
 * A product can sit in several categories. The deepest is the most specific
 * statement about what the product is, so it anchors both the widening rings
 * and the "See more in ..." link — the same choice in both places, or the
 * heading would name a department the rail was not built from.
 *
 * Ties are broken by id so the choice is stable between renders.
 */
export const anchorCategoryId = (
  productCategoryIds: string[],
  byId: Map<string, CategoryNode>
): string | null => {
  const known = productCategoryIds.filter((id) => byId.has(id))
  if (!known.length) return null

  return known
    .map((id) => ({ id, depth: ancestorChain(id, byId).length }))
    .sort((a, b) => b.depth - a.depth || a.id.localeCompare(b.id))[0].id
}

export const categoryLadder = (
  productCategoryIds: string[],
  byId: Map<string, CategoryNode>
): string[][] => {
  if (!productCategoryIds.length) return []

  const anchorId = anchorCategoryId(productCategoryIds, byId)
  if (!anchorId) return [productCategoryIds]

  const rings: string[][] = [[...new Set(productCategoryIds)]]
  for (const ancestor of ancestorChain(anchorId, byId).slice(1)) {
    rings.push(subtreeIds(ancestor.id, byId))
  }

  return rings
}

/**
 * How close two prices are, 1 for identical and 0 for an order of magnitude
 * apart. Ratio-based rather than absolute, so ₱200 vs ₱400 counts as the same
 * distance as ₱2,000 vs ₱4,000 — which is how shoppers read price.
 */
export const priceAffinity = (a: number | null, b: number | null): number => {
  if (a === null || b === null || a <= 0 || b <= 0) return 0
  const ratio = a > b ? a / b : b / a
  return Math.max(0, 1 - Math.log10(ratio))
}

const overlaps = (a: string[] = [], b: string[] = []): number => {
  if (!a.length || !b.length) return 0
  const set = new Set(a)
  return b.filter((value) => set.has(value)).length
}

/**
 * Rank within a ring. Ring membership already decided relevance, so this only
 * orders what is in the ring; it never promotes a product from a wider ring
 * above a tighter one.
 */
export const scoreCandidate = (
  current: SimilarCandidate,
  candidate: SimilarCandidate
): number => {
  const sharedCategories = overlaps(current.categoryIds, candidate.categoryIds)
  const sharedTags = overlaps(current.tagIds, candidate.tagIds)
  const sameType =
    current.typeId && candidate.typeId && current.typeId === candidate.typeId
      ? 1
      : 0
  const sameCollection =
    current.collectionId &&
    candidate.collectionId &&
    current.collectionId === candidate.collectionId
      ? 1
      : 0

  return (
    sharedCategories * 4 +
    sharedTags * 3 +
    sameType * 2 +
    sameCollection * 2 +
    priceAffinity(current.priceMinor, candidate.priceMinor)
  )
}

/**
 * Pick the rail's products from rings ordered tightest-first.
 *
 * Ring order is relevance and is never overridden: a product from the viewer's
 * own sub-category always outranks one that merely shares a grandparent, however
 * close its price. Scoring only orders products *within* a ring.
 *
 * Never the product being viewed, never the same product twice, never something
 * that cannot be bought. Returns fewer than `max` — possibly none — when the
 * catalogue genuinely has nothing else to show. An empty result is a real
 * answer and the caller renders nothing, rather than padding the rail with
 * unrelated items.
 */
export const selectSimilar = (
  current: SimilarCandidate,
  rings: SimilarCandidate[][],
  { max = SIMILAR_MAX }: { max?: number } = {}
): SimilarCandidate[] => {
  const picked: SimilarCandidate[] = []
  const takenIds = new Set<string>([current.id])
  const takenHandles = new Set<string>(current.handle ? [current.handle] : [])

  for (const ring of rings) {
    if (picked.length >= max) break

    const eligible = ring.filter((candidate) => {
      if (!candidate.purchasable) return false
      if (takenIds.has(candidate.id)) return false
      // Two rows can carry the same handle after an import; the handle is what
      // the link uses, so a duplicate would be two cards going to one page.
      if (candidate.handle && takenHandles.has(candidate.handle)) return false
      takenIds.add(candidate.id)
      if (candidate.handle) takenHandles.add(candidate.handle)
      return true
    })

    eligible.sort((a, b) => {
      const byScore = scoreCandidate(current, b) - scoreCandidate(current, a)
      if (byScore !== 0) return byScore
      // Stable, explainable tiebreak so the same page renders the same order.
      return (a.id || "").localeCompare(b.id || "")
    })

    picked.push(...eligible.slice(0, max - picked.length))
  }

  return picked
}
