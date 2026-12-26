export const DEFAULT_PRODUCT_LIMIT = 12

/**
 * Page size and offset for a product list request.
 *
 * Lives here rather than in `lib/data/products.ts` because that module is
 * `'use server'`, which may only export async functions.
 *
 * A caller that passes `limit: undefined` explicitly must still get the
 * default, never "no limit". Sending no limit makes the store API apply its
 * own default of 50 rows, which is how the product page once came to render
 * 50 unrelated products in its "Similar items" rail.
 */
export const resolveListWindow = (
  limit?: number,
  pageParam = 1
): { limit: number; offset: number } => {
  const resolved = limit && limit > 0 ? limit : DEFAULT_PRODUCT_LIMIT
  const page = Math.max(pageParam, 1)
  return { limit: resolved, offset: (page - 1) * resolved }
}
