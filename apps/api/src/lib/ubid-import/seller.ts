/**
 * Resolve which store this request is acting as.
 *
 * The Seller Center resolves its store from the session (set by
 * /vendor/sellers/select), while API clients pass x-seller-id. Core exposes the
 * resolved value as req.seller_context, so prefer that and fall back to the
 * header — otherwise these routes work from curl and fail from the UI.
 */
export const sellerIdFrom = (req: any): string | null =>
  req?.seller_context?.seller_id ?? (req?.headers?.["x-seller-id"] as string) ?? null
