/**
 * Decide which URL query parameters are product attribute filters.
 *
 * The listing used to treat EVERY unrecognised query parameter as an attribute
 * filter. Nothing in the catalogue carries an attribute called `fbclid`, so the
 * filter matched no products and the page said "0 listings":
 *
 *   /categories/fashion                       -> 75 listings
 *   /categories/fashion?utm_source=facebook   ->  0 listings
 *   /categories/fashion?fbclid=abc123         ->  0 listings
 *   /categories/fashion?gclid=xyz             ->  0 listings
 *
 * Every ad click, shared link and newsletter link lands with a parameter like
 * one of those, so the department would look empty to exactly the visitors a
 * campaign just paid for. An unknown parameter must be ignored, never treated
 * as a filter that silently hides the catalogue.
 *
 * `known` is the set of attribute handles the store actually publishes
 * (`GET /store/product-attributes`), so a real facet such as `size` still
 * filters normally.
 */

/** Parameters that drive the listing itself rather than filtering products. */
export const RESERVED_LISTING_PARAMS = new Set([
  "query",
  "page",
  "sortBy",
  "min_price",
  "max_price",
])

export const selectAttributeFilters = (
  params: Iterable<[string, string]>,
  known: Iterable<string>
): Record<string, string[]> => {
  const knownHandles = new Set(known)
  const selected: Record<string, string[]> = {}

  for (const [key, raw] of params) {
    if (RESERVED_LISTING_PARAMS.has(key)) continue
    if (!knownHandles.has(key)) continue
    if (!raw) continue

    const values = raw.split(",").filter(Boolean)
    if (!values.length) continue

    // Repeated keys (?size=40&size=41) accumulate rather than overwrite.
    selected[key] = [...new Set([...(selected[key] ?? []), ...values])]
  }

  return selected
}
