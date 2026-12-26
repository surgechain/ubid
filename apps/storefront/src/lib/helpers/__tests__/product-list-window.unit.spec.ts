import {
  DEFAULT_PRODUCT_LIMIT,
  resolveListWindow,
} from "../product-list-window"

describe("resolveListWindow", () => {
  it("honours an explicit limit", () => {
    expect(resolveListWindow(24)).toEqual({ limit: 24, offset: 0 })
  })

  it("falls back to the default when no limit is given", () => {
    expect(resolveListWindow()).toEqual({
      limit: DEFAULT_PRODUCT_LIMIT,
      offset: 0,
    })
  })

  it("falls back to the default when the limit is explicitly undefined", () => {
    // The regression: `limit: undefined` used to be spread over the computed
    // default, so the request went out with no limit and the store API applied
    // its own default of 50 rows.
    expect(resolveListWindow(undefined).limit).toBe(DEFAULT_PRODUCT_LIMIT)
  })

  it("never resolves to a falsy or negative page size", () => {
    expect(resolveListWindow(0).limit).toBe(DEFAULT_PRODUCT_LIMIT)
    expect(resolveListWindow(-5).limit).toBe(DEFAULT_PRODUCT_LIMIT)
  })

  it("offsets by whole pages", () => {
    expect(resolveListWindow(10, 3)).toEqual({ limit: 10, offset: 20 })
  })

  it("treats page 0 and negative pages as the first page", () => {
    expect(resolveListWindow(10, 0).offset).toBe(0)
    expect(resolveListWindow(10, -2).offset).toBe(0)
  })

  it("derives the offset from the resolved limit, not the raw one", () => {
    expect(resolveListWindow(undefined, 2).offset).toBe(DEFAULT_PRODUCT_LIMIT)
  })
})
