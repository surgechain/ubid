import {
  ancestorChain,
  anchorCategoryId,
  categoryLadder,
  priceAffinity,
  scoreCandidate,
  selectSimilar,
  subtreeIds,
  SIMILAR_MAX,
  type CategoryNode,
  type SimilarCandidate,
} from "../similar-products"

/**
 * The real shape of the uBid taxonomy on 2026-12-26, which is what makes the
 * widening rings necessary: the leaf the viewed product sits in holds 3
 * products, so a leaf-only rail would show two cards.
 */
const TREE: CategoryNode[] = [
  { id: "fashion", name: "Fashion", handle: "fashion", parent_category_id: null },
  { id: "shoes", name: "Shoes", handle: "shoes", parent_category_id: "fashion" },
  { id: "sneakers", name: "Sneakers", handle: "sneakers", parent_category_id: "shoes" },
  { id: "retro", name: "Retro", handle: "retro", parent_category_id: "sneakers" },
  { id: "hightop", name: "High Top", handle: "high-top", parent_category_id: "sneakers" },
  { id: "lowtop", name: "Low Top", handle: "low-top", parent_category_id: "sneakers" },
  { id: "boots", name: "Boots", handle: "boots", parent_category_id: "shoes" },
  { id: "chelsea", name: "Chelsea Boots", handle: "chelsea-boots", parent_category_id: "boots" },
  { id: "bags", name: "Bags", handle: "bags", parent_category_id: "fashion" },
  { id: "electronics", name: "Electronics", handle: "electronics", parent_category_id: null },
]
const byId = new Map(TREE.map((node) => [node.id, node]))

const product = (
  id: string,
  categoryIds: string[],
  priceMinor: number | null = 10000,
  extra: Partial<SimilarCandidate> = {}
): SimilarCandidate => ({
  id,
  handle: id,
  title: id,
  categoryIds,
  priceMinor,
  purchasable: true,
  ...extra,
})

describe("ancestorChain", () => {
  it("walks from the leaf to the root, nearest first", () => {
    expect(ancestorChain("retro", byId).map((c) => c.id)).toEqual([
      "retro",
      "sneakers",
      "shoes",
      "fashion",
    ])
  })

  it("returns a root category as a chain of one", () => {
    expect(ancestorChain("fashion", byId).map((c) => c.id)).toEqual(["fashion"])
  })

  it("returns nothing for a category the tree does not hold", () => {
    expect(ancestorChain("ghost", byId)).toEqual([])
  })

  it("terminates on a parent cycle instead of hanging the render", () => {
    const cyclic = new Map<string, CategoryNode>([
      ["a", { id: "a", name: "A", handle: "a", parent_category_id: "b" }],
      ["b", { id: "b", name: "B", handle: "b", parent_category_id: "a" }],
    ])
    expect(ancestorChain("a", cyclic).map((c) => c.id)).toEqual(["a", "b"])
  })
})

describe("subtreeIds", () => {
  it("collects a whole branch", () => {
    expect(subtreeIds("sneakers", byId).sort()).toEqual(
      ["hightop", "lowtop", "retro", "sneakers"].sort()
    )
  })

  it("collects every descendant at every depth", () => {
    expect(subtreeIds("fashion", byId).sort()).toEqual(
      ["bags", "boots", "chelsea", "fashion", "hightop", "lowtop", "retro", "shoes", "sneakers"].sort()
    )
  })

  it("excludes a different root's branch", () => {
    expect(subtreeIds("fashion", byId)).not.toContain("electronics")
  })

  it("returns a leaf as itself", () => {
    expect(subtreeIds("retro", byId)).toEqual(["retro"])
  })
})

describe("anchorCategoryId", () => {
  it("picks the deepest of several categories", () => {
    expect(anchorCategoryId(["fashion", "shoes", "retro"], byId)).toBe("retro")
  })

  it("ignores categories the tree does not know", () => {
    expect(anchorCategoryId(["ghost", "bags"], byId)).toBe("bags")
  })

  it("is null when none of the categories are known", () => {
    expect(anchorCategoryId(["ghost"], byId)).toBeNull()
    expect(anchorCategoryId([], byId)).toBeNull()
  })

  it("breaks a depth tie deterministically", () => {
    // Both are depth 4; order of the input must not change the answer, or the
    // heading link would flap between renders.
    expect(anchorCategoryId(["lowtop", "hightop"], byId)).toBe(
      anchorCategoryId(["hightop", "lowtop"], byId)
    )
  })

  it("names the category the ladder actually widened from", () => {
    // The heading says "See more in X"; ring 0 must be exactly that category's
    // subtree, not merely contain it. Asserting containment would pass even if
    // ring 0 were the whole department.
    const ids = ["fashion", "retro"]
    const anchor = anchorCategoryId(ids, byId) as string
    expect(categoryLadder(ids, byId)[0].sort()).toEqual(
      subtreeIds(anchor, byId).sort()
    )
  })
})

describe("categoryLadder", () => {
  it("widens one ancestor at a time", () => {
    const rings = categoryLadder(["retro"], byId)
    expect(rings[0]).toEqual(["retro"])
    expect(rings[1].sort()).toEqual(["hightop", "lowtop", "retro", "sneakers"].sort())
    expect(rings[2]).toContain("chelsea")
    expect(rings[3]).toContain("bags")
    expect(rings).toHaveLength(4)
  })

  it("anchors on the deepest category when a product sits in several", () => {
    // Anchoring on the shallower "fashion" would make the first ring the whole
    // department, which is exactly the bug this rail replaces.
    const rings = categoryLadder(["fashion", "retro"], byId)
    expect(rings[1].sort()).toEqual(["hightop", "lowtop", "retro", "sneakers"].sort())
  })

  it("keeps ring 0 tight when the product also carries a department tag", () => {
    // The regression. 25 of 180 live products are filed as [Fashion,
    // Women's Fashion], so a leaf-plus-root filing is normal here. If ring 0
    // were the raw ids, one department tag would put the whole department in
    // the tightest ring and the rail would mix shoes with shirts again.
    const rings = categoryLadder(["retro", "fashion"], byId)
    expect(rings[0]).toEqual(["retro"])
    expect(rings[0]).not.toContain("fashion")
    expect(rings[0]).not.toContain("bags")
  })

  it("gives a product filed at a non-leaf node a ring of its own", () => {
    // Filed at Sneakers, which holds no products directly. Ring 0 must still
    // be the Sneakers subtree, not a jump straight to the Shoes subtree, or
    // sandals and boots would rank level with other sneakers.
    const rings = categoryLadder(["sneakers"], byId)
    expect(rings[0].sort()).toEqual(
      ["hightop", "lowtop", "retro", "sneakers"].sort()
    )
    expect(rings[1]).toContain("chelsea")
  })

  it("does not drop a category from another tree", () => {
    // Electronics is not in Retro's ancestor chain, so it can only appear if
    // the ladder adds it deliberately. Dropping it would silently ignore a
    // category the product says it belongs to.
    const rings = categoryLadder(["retro", "electronics"], byId)
    expect(rings[0]).toEqual(["retro"])
    expect(rings[1]).toEqual(["electronics"])
    expect(rings[2]).toContain("sneakers")
  })

  it("produces a single ring for a root category", () => {
    expect(categoryLadder(["electronics"], byId)).toEqual([["electronics"]])
  })

  it("returns no rings for a product with no category", () => {
    expect(categoryLadder([], byId)).toEqual([])
  })
})

describe("priceAffinity", () => {
  it("is 1 for an identical price", () => {
    expect(priceAffinity(5000, 5000)).toBe(1)
  })

  it("is symmetric", () => {
    expect(priceAffinity(2000, 8000)).toBeCloseTo(priceAffinity(8000, 2000))
  })

  it("treats equal ratios as equal distance regardless of magnitude", () => {
    expect(priceAffinity(20000, 40000)).toBeCloseTo(priceAffinity(200000, 400000))
  })

  it("reaches 0 an order of magnitude apart and never goes negative", () => {
    expect(priceAffinity(1000, 10000)).toBeCloseTo(0)
    expect(priceAffinity(1000, 1000000)).toBe(0)
  })

  it("is 0 when either price is missing or nonsensical", () => {
    expect(priceAffinity(null, 5000)).toBe(0)
    expect(priceAffinity(5000, null)).toBe(0)
    expect(priceAffinity(0, 5000)).toBe(0)
    expect(priceAffinity(-100, 5000)).toBe(0)
  })
})

describe("scoreCandidate", () => {
  const current = product("current", ["retro"], 10000)

  it("ranks a shared category above a merely similar price", () => {
    const sameCategory = product("a", ["retro"], 90000)
    const samePrice = product("b", ["bags"], 10000)
    expect(scoreCandidate(current, sameCategory)).toBeGreaterThan(
      scoreCandidate(current, samePrice)
    )
  })

  it("separates two same-category products by price closeness", () => {
    const near = product("near", ["retro"], 11000)
    const far = product("far", ["retro"], 95000)
    expect(scoreCandidate(current, near)).toBeGreaterThan(scoreCandidate(current, far))
  })

  it("scores tag overlap when tags exist", () => {
    const tagged = product("t", ["bags"], 10000, { tagIds: ["waterproof"] })
    const withTags = { ...current, tagIds: ["waterproof"] }
    expect(scoreCandidate(withTags, tagged)).toBeGreaterThan(
      scoreCandidate(withTags, product("u", ["bags"], 10000))
    )
  })

  it("scores type and collection when they exist", () => {
    const base = { ...current, typeId: "shoe", collectionId: "aw26" }
    const sameType = product("x", ["bags"], 10000, { typeId: "shoe" })
    const sameCollection = product("y", ["bags"], 10000, { collectionId: "aw26" })
    const neither = product("z", ["bags"], 10000)
    expect(scoreCandidate(base, sameType)).toBeGreaterThan(scoreCandidate(base, neither))
    expect(scoreCandidate(base, sameCollection)).toBeGreaterThan(scoreCandidate(base, neither))
  })

  it("does not reward two products for both lacking a type or collection", () => {
    // Null === null must not count as a match, or every untyped product in the
    // catalogue — which today is all 180 of them — would score as sharing a
    // type with every other one, and the price term would stop deciding
    // anything. Both sides are explicitly null here so the comparison is
    // really exercised.
    const untypedCurrent = product("current", ["retro"], 10000, {
      typeId: null,
      collectionId: null,
    })
    const bothNull = product("a", ["bags"], 10000, {
      typeId: null,
      collectionId: null,
    })
    const typedDifferently = product("b", ["bags"], 10000, {
      typeId: "shoe",
      collectionId: "aw26",
    })

    expect(scoreCandidate(untypedCurrent, bothNull)).toBe(
      scoreCandidate(untypedCurrent, typedDifferently)
    )
    // And a shared non-null type still beats it, so the term is not inert.
    const typedCurrent = { ...untypedCurrent, typeId: "shoe" }
    expect(scoreCandidate(typedCurrent, typedDifferently)).toBeGreaterThan(
      scoreCandidate(typedCurrent, bothNull)
    )
  })
})

describe("selectSimilar", () => {
  const current = product("current", ["retro"], 10000)

  it("never includes the product being viewed", () => {
    const out = selectSimilar(current, [[current, product("a", ["retro"])]])
    expect(out.map((p) => p.id)).toEqual(["a"])
  })

  it("excludes the viewed product even when a ring repeats it by handle", () => {
    const twin = { ...product("other-id", ["retro"]), handle: "current" }
    expect(selectSimilar(current, [[twin]])).toEqual([])
  })

  it("dedupes a product that appears in more than one ring", () => {
    const a = product("a", ["retro"])
    const out = selectSimilar(current, [[a], [a, product("b", ["hightop"])]])
    expect(out.map((p) => p.id)).toEqual(["a", "b"])
  })

  it("dedupes two different ids sharing one handle", () => {
    const a = product("id-1", ["retro"])
    const b = { ...product("id-2", ["retro"]), handle: "id-1" }
    expect(selectSimilar(current, [[a, b]]).map((p) => p.id)).toEqual(["id-1"])
  })

  it("skips what cannot be bought", () => {
    const sold = product("sold", ["retro"], 10000, { purchasable: false })
    const live = product("live", ["retro"])
    expect(selectSimilar(current, [[sold, live]]).map((p) => p.id)).toEqual(["live"])
  })

  it("keeps a nearer ring ahead of a wider one whatever the price", () => {
    // The wider-ring product has the identical price and would win on score;
    // ring order must still put the same-category product first.
    const nearRing = product("same-category", ["retro"], 99000)
    const wideRing = product("distant-category", ["bags"], 10000)
    expect(selectSimilar(current, [[nearRing], [wideRing]]).map((p) => p.id)).toEqual([
      "same-category",
      "distant-category",
    ])
  })

  it("orders within a ring by score", () => {
    const far = product("far", ["retro"], 90000)
    const near = product("near", ["retro"], 10500)
    expect(selectSimilar(current, [[far, near]]).map((p) => p.id)).toEqual(["near", "far"])
  })

  it("caps the rail at max and stops reading wider rings once full", () => {
    const ring = Array.from({ length: 30 }, (_, i) => product(`p${i}`, ["retro"]))
    expect(selectSimilar(current, [ring, [product("wide", ["bags"])]])).toHaveLength(
      SIMILAR_MAX
    )
    expect(
      selectSimilar(current, [ring, [product("wide", ["bags"])]]).map((p) => p.id)
    ).not.toContain("wide")
  })

  it("returns an empty rail rather than padding it with unrelated items", () => {
    expect(selectSimilar(current, [[], []])).toEqual([])
  })

  it("is deterministic for equal scores", () => {
    const ring = [product("b", ["retro"]), product("a", ["retro"]), product("c", ["retro"])]
    const once = selectSimilar(current, [ring]).map((p) => p.id)
    const twice = selectSimilar(current, [[...ring].reverse()]).map((p) => p.id)
    expect(once).toEqual(twice)
  })
})
