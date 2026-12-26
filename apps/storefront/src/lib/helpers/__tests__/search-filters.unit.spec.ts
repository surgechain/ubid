import { buildSearchFilters } from "../search-filters"

/**
 * The regression these pin: a category page passed `collection_id: undefined`
 * and `seller_id: undefined`, the SDK serialised both, and the store API
 * either rejected the request (seller_id) or filtered the catalogue down to
 * nothing (collection_id=). Every category page showed "0 listings".
 *
 * `toEqual` is deliberate over `toMatchObject`: the whole point is which keys
 * are ABSENT, and toMatchObject would pass with the bad keys present.
 */
describe("buildSearchFilters", () => {
  it("omits every filter when none is given", () => {
    expect(buildSearchFilters({})).toEqual({})
  })

  it("omits a key that is explicitly undefined", () => {
    // The regression itself: an undefined collection_id must not reach the API.
    const filters = buildSearchFilters({
      category_id: ["cat_1"],
      collection_id: undefined,
      query: undefined,
    })
    expect(filters).toEqual({ category_id: ["cat_1"] })
    expect("collection_id" in filters).toBe(false)
    expect("q" in filters).toBe(false)
  })

  it("never emits a seller_id, which the store API rejects outright", () => {
    const filters = buildSearchFilters({
      category_id: "cat_1",
      // @ts-expect-error - proves the builder drops it even if a caller tries
      seller_id: "sel_1",
    })
    expect("seller_id" in filters).toBe(false)
  })

  it("omits an empty array of category ids", () => {
    expect(buildSearchFilters({ category_id: [] })).toEqual({})
  })

  it("omits an array holding only empty strings", () => {
    expect(buildSearchFilters({ category_id: ["", ""] })).toEqual({})
  })

  it("omits an empty or whitespace-only query", () => {
    expect(buildSearchFilters({ query: "" })).toEqual({})
    expect(buildSearchFilters({ query: "   " })).toEqual({})
  })

  it("keeps and trims a real query", () => {
    expect(buildSearchFilters({ query: "  boot " })).toEqual({ q: "boot" })
  })

  it("keeps a single category id and a collection id", () => {
    expect(
      buildSearchFilters({ category_id: "cat_1", collection_id: "col_1" })
    ).toEqual({ category_id: "cat_1", collection_id: "col_1" })
  })

  it("keeps a full subtree of category ids", () => {
    const subtree = ["cat_1", "cat_2", "cat_3"]
    expect(buildSearchFilters({ category_id: subtree })).toEqual({
      category_id: subtree,
    })
  })
})
