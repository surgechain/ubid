/**
 * Resolve which store this request is acting as.
 *
 * 🔒 The ONLY source is `req.seller_context`, which core's
 * `ensureSellerMiddleware` sets *after* validating the caller against
 * `seller_member` (packages/core/src/api/utils/ensure-seller-middleware.ts).
 *
 * This function used to fall back to the raw `x-seller-id` header when the
 * context was absent, on the reasoning that the Seller Center resolves its
 * store from the session while API clients pass the header. That reasoning was
 * wrong twice over:
 *
 *  1. It is unnecessary. `ensureSellerMiddleware` already reads BOTH
 *     `x-seller-id` and `req.session.seller_id`, so the UI's session path
 *     produces a `seller_context` exactly like the curl path does. The
 *     fallback never carried a request the context did not already carry.
 *  2. It is an identity made of an unauthenticated header. Today the fallback
 *     is unreachable because the middleware is registered on `/vendor/*` and
 *     refuses the request before any handler runs. The moment a uBid vendor
 *     route is exempted from that middleware, moved under a sellerless
 *     matcher, or mounted without `@mercurjs/core`, a forged header would
 *     *become* the seller id — on reads and writes alike. Every uBid vendor
 *     route resolves its seller through this one function, so that is 44
 *     handlers at once.
 *
 * The fallback is therefore gone for reads as well as writes: no uBid vendor
 * read is safe to serve on an unauthenticated header either, because every one
 * of them returns seller-scoped data (a store's imports, its Shopify
 * connections, its measurements, its proposals). Removing it means the
 * exemption scenario above degrades to a refusal instead of to impersonation.
 *
 * The coverage this relies on is asserted, not assumed:
 * `apps/api/src/api/vendor/__tests__/vendor-seller-context.unit.spec.ts`.
 */
const sellerIdFrom = (req: any): string | null =>
  req?.seller_context?.seller_id ?? null

/**
 * Resolve the acting store or refuse the request.
 *
 * Returns the validated seller id, or `null` after answering 401 — so every
 * call site reads `const sellerId = requireSellerId(req, res); if (!sellerId) return`.
 *
 * 401 rather than 400: a missing seller context is not a malformed request, it
 * is a request that has not established who it is acting as. The previous 400
 * described the fix as "send the x-seller-id header", which is the exact
 * instruction this change exists to stop honouring on its own.
 */
export const requireSellerId = (req: any, res: any): string | null => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    res.status(401).json({
      type: "unauthorized",
      message:
        "No validated seller context on this request. A vendor route acts as " +
        "the store the authenticated member was verified against; it cannot " +
        "act as a store named only by a request header.",
    })
    return null
  }
  return sellerId
}
