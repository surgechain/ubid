import { defineMiddlewares } from "@medusajs/medusa"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type {
  MedusaNextFunction,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { getCarrier } from "../lib/ubid-shipping/carrier/base"

/** Medusa composes provider ids as `<identifier>_<instance id>`. */
const UBID_CARRIER_PROVIDER_PREFIX = "ubid-carrier_"

/**
 * uBid policy: a seller account only becomes operational once an admin approves it.
 *
 * Mercur ships `pending_approval` as a *visibility* flag — `resolveVisibleSellerIds`
 * hides non-open sellers from the storefront, but no vendor route consults the
 * status. An unapproved store could therefore create products, promotions, price
 * lists and stock locations before a human ever looked at it.
 *
 * This middleware closes that gap at the authorization layer: writes are refused
 * for any store that is not `open`, except the handful of endpoints onboarding
 * itself needs — otherwise a pending seller could not finish signing up.
 */

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

// Matched against the path with the /vendor prefix removed.
const ONBOARDING_WRITE_ALLOWLIST: RegExp[] = [
  /^\/sellers$/,                                                    // create the store
  /^\/sellers\/[^/]+$/,                                             // edit own store profile
  /^\/sellers\/[^/]+\/(address|payment-details|professional-details)$/,
  /^\/sellers\/select$/,
  /^\/members\/me$/,
  /^\/payout-accounts(\/.*)?$/,                                     // payout provider onboarding
  /^\/uploads(\/.*)?$/,                                             // logo and banner
]

const OPERATIONAL_STATUS = "open"

const requireOperationalSeller = async (
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction
) => {
  try {
    if (READ_METHODS.has(req.method)) {
      return next()
    }

    const sellerId = req.headers["x-seller-id"] as string | undefined
    if (!sellerId) {
      // No store selected yet — Mercur’s own middleware decides what that means.
      return next()
    }

    const path = (req.originalUrl || req.path || "").split("?")[0]
    const scoped = path.replace(/^\/vendor/, "")
    if (ONBOARDING_WRITE_ALLOWLIST.some((re) => re.test(scoped))) {
      return next()
    }

    const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
    const { data } = await query.graph({
      entity: "seller",
      fields: ["id", "status"],
      filters: { id: sellerId },
    })

    const status = data?.[0]?.status
    if (!status || status === OPERATIONAL_STATUS) {
      return next()
    }

    return res.status(403).json({
      type: "not_allowed",
      message:
        `Your store is ${String(status).replace(/_/g, " ")}. ` +
        `You can finish your store details and read your account, but you cannot ` +
        `trade until uBid approves it.`,
    })
  } catch (e) {
    return next(e)
  }
}


/**
 * F-34 · Refuse a shipping option backed by a carrier that cannot exist.
 *
 * 🚨 Found by the integration test, not by reading the code: registering a
 * fulfillment provider with Medusa does NOT stop a seller creating a shipping
 * option through it. A flat-price option is created without the provider's
 * `validateOption` ever being consulted, so the marketplace happily sold
 * shipping backed by an adapter that does not exist — the exact hole F-34 was
 * opened to close.
 *
 * The guard lives here rather than in the provider because this is the layer
 * that is actually on the request path for every creation.
 */
export const refuseUnreachableCarrierOption = async (
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction
) => {
  try {
    const providerId = (req.body as { provider_id?: string } | undefined)?.provider_id
    if (!providerId || !providerId.startsWith(UBID_CARRIER_PROVIDER_PREFIX)) {
      // Not a uBid carrier option (e.g. manual_manual) — not ours to judge.
      return next()
    }
    // Provider ids are `<identifier>_<instance id>`; the instance id is the
    // carrier's configured key in medusa-config.
    const instance = providerId.slice(UBID_CARRIER_PROVIDER_PREFIX.length)
    const carrierId = instance.replace(/-/g, "_")
    try {
      getCarrier(carrierId)
    } catch {
      return res.status(400).json({
        message:
          `Shipping option refused: carrier '${carrierId}' is not connected. ` +
          `A carrier-rated option must not exist before the carrier does, or ` +
          `buyers are sold a delivery nothing can fulfil.`,
      })
    }
    return next()
  } catch (e) {
    return next(e)
  }
}

export default defineMiddlewares({
  routes: [
    {
      matcher: "/vendor/*",
      middlewares: [requireOperationalSeller],
    },
    {
      matcher: "/vendor/shipping-options",
      methods: ["POST"],
      middlewares: [refuseUnreachableCarrierOption],
    },
    {
      // Shopify signs the RAW request body. Re-serialising the parsed JSON
      // changes key order and whitespace, so the HMAC of a genuine delivery
      // would never match and every webhook would be rejected as forged.
      matcher: "/ubid/shopify/webhook",
      methods: ["POST"],
      bodyParser: { preserveRawBody: true },
    },
    {
      // Same reason as Shopify above: a provider that signs the raw body cannot
      // be verified against a re-serialised copy of it. Xendit's token does not
      // need this, but PayMongo's HMAC does, and the endpoint is shared.
      matcher: "/ubid/payments/webhook/*",
      methods: ["POST"],
      bodyParser: { preserveRawBody: true },
    },
  ],
})