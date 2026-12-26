/**
 * Build the filter half of a `/store/products` query.
 *
 * The point of this is what it leaves OUT. The SDK serialises whatever keys
 * it is handed, including ones set to `undefined`, and the store API is not
 * forgiving about empty values:
 *
 *   &seller_id=      -> 400  Invalid request: Unrecognized fields: 'seller_id'
 *   &collection_id=  -> 200  count 0   (filters the whole catalogue away)
 *   &attributes=     -> 400  Expected type: 'object' for field 'attributes'
 *
 * Passing `collection_id: undefined` on a category page was enough to return
 * nothing, and `seller_id` — which no caller ever set, and which the API does
 * not accept at all — failed the request outright. Both were invisible because
 * the caller swallowed the rejection and rendered an empty grid.
 *
 * So: a key is present only when it carries a usable value.
 */
export type SearchFilters = {
  q?: string
  category_id?: string | string[]
  collection_id?: string | string[]
}

const usable = (value?: string | string[]): boolean => {
  if (value === undefined || value === null) return false
  if (Array.isArray(value)) return value.length > 0 && value.some(Boolean)
  return value.trim().length > 0
}

export const buildSearchFilters = ({
  query,
  category_id,
  collection_id,
}: {
  query?: string
  category_id?: string | string[]
  collection_id?: string | string[]
}): SearchFilters => {
  const filters: SearchFilters = {}

  if (usable(query)) filters.q = (query as string).trim()
  if (usable(category_id)) filters.category_id = category_id
  if (usable(collection_id)) filters.collection_id = collection_id

  return filters
}
