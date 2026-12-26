import {
  RESERVED_LISTING_PARAMS,
  selectAttributeFilters,
} from "../attribute-filters"

const KNOWN = ["size", "color", "condition"]
const params = (qs: string): [string, string][] => [...new URLSearchParams(qs)]

describe("selectAttributeFilters", () => {
  it("keeps a real facet", () => {
    expect(selectAttributeFilters(params("size=42"), KNOWN)).toEqual({
      size: ["42"],
    })
  })

  it("splits a comma list", () => {
    expect(selectAttributeFilters(params("size=40,41"), KNOWN)).toEqual({
      size: ["40", "41"],
    })
  })

  it("accumulates a repeated key instead of overwriting it", () => {
    expect(selectAttributeFilters(params("size=40&size=41"), KNOWN)).toEqual({
      size: ["40", "41"],
    })
  })

  it("does not duplicate a value repeated across keys", () => {
    expect(selectAttributeFilters(params("size=40&size=40"), KNOWN)).toEqual({
      size: ["40"],
    })
  })

  // The regression. Each of these used to empty the whole department.
  it.each([
    "utm_source=facebook",
    "utm_medium=cpc&utm_campaign=launch",
    "fbclid=abc123",
    "gclid=xyz",
    "ref=newsletter",
    "wheel=0",
  ])("ignores the tracking parameter %s", (qs) => {
    expect(selectAttributeFilters(params(qs), KNOWN)).toEqual({})
  })

  it("keeps a real facet even when a tracking parameter rides along", () => {
    // An ad click that also carries a filter must still filter, not break.
    expect(
      selectAttributeFilters(params("fbclid=abc&size=42&utm_source=fb"), KNOWN)
    ).toEqual({ size: ["42"] })
  })

  it("ignores the listing's own control parameters", () => {
    for (const reserved of RESERVED_LISTING_PARAMS) {
      expect(selectAttributeFilters(params(`${reserved}=1`), KNOWN)).toEqual({})
    }
  })

  it("ignores a known facet with an empty value", () => {
    expect(selectAttributeFilters(params("size="), KNOWN)).toEqual({})
    expect(selectAttributeFilters(params("size=,,"), KNOWN)).toEqual({})
  })

  it("filters nothing when the store publishes no facets", () => {
    // Facets not loaded yet, or the request failed: showing the unfiltered
    // department is right, hiding everything is not.
    expect(selectAttributeFilters(params("size=42"), [])).toEqual({})
  })

  it("returns an empty object for an empty query string", () => {
    expect(selectAttributeFilters(params(""), KNOWN)).toEqual({})
  })
})
