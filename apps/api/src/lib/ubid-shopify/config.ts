/**
 * Shopify connector configuration.
 *
 * Everything version- or host-shaped lives here, because every one of these is
 * a reviewed decision rather than an implementation detail: the API version is
 * pinned (ADR-004), the scopes are the minimum ruling 4 allows, and the host a
 * token is ever sent to is constrained rather than taken from user input.
 */

/** Pinned. A bump is a reviewed change, not a dependency upgrade. */
export const SHOPIFY_API_VERSION = "2026-07"

/** Ruling 4: read-only, catalogue only. No orders, no customers, no writes. */
export const SHOPIFY_SCOPES = ["read_products", "read_inventory", "read_locations"]

export const SHOPIFY_WEBHOOK_TOPICS = [
  "products/create",
  "products/update",
  "products/delete",
  "inventory_levels/update",
  "bulk_operations/finish",
  "app/uninstalled",
  // Mandatory for a public app. Not optional, and not a later chore.
  "customers/data_request",
  "customers/redact",
  "shop/redact",
]

export interface ShopifyEnv {
  apiKey: string
  apiSecret: string
  appUrl: string
  /** Only set outside production. Redirects Shopify traffic at a local double. */
  testBaseUrl: string | null
  testShopSuffix: string | null
}

export const shopifyEnv = (): ShopifyEnv => ({
  apiKey: process.env.SHOPIFY_API_KEY || "",
  apiSecret: process.env.SHOPIFY_API_SECRET || "",
  appUrl: process.env.UBID_APP_URL || "https://ubid.surgechain.io",
  testBaseUrl: process.env.SHOPIFY_TEST_BASE_URL || null,
  testShopSuffix: process.env.SHOPIFY_TEST_SHOP_SUFFIX || null,
})

const REAL_SHOP = /^[a-z0-9][a-z0-9-]{0,58}[a-z0-9]\.myshopify\.com$/

/**
 * A shop domain arrives from a redirect, a form field or a webhook header —
 * all of them attacker-reachable. It decides which host we send a token to, so
 * it is validated against a shape, never merely trimmed.
 */
export const isTestShop = (shop: string, env = shopifyEnv()): boolean =>
  !!(env.testBaseUrl && env.testShopSuffix && shop.endsWith(env.testShopSuffix))

export const normaliseShopDomain = (raw: unknown, env = shopifyEnv()): string | null => {
  if (typeof raw !== "string") return null
  let s = raw.trim().toLowerCase()
  s = s.replace(/^https?:\/\//, "").replace(/\/.*$/, "")
  if (!s) return null
  if (REAL_SHOP.test(s)) return s
  if (isTestShop(s, env)) return s
  // A bare handle is a convenience the Seller Center form allows.
  if (/^[a-z0-9][a-z0-9-]{0,58}[a-z0-9]$/.test(s)) {
    const full = `${s}.myshopify.com`
    return REAL_SHOP.test(full) ? full : null
  }
  return null
}

/** The origin a token may be sent to. Never interpolated from raw input. */
export const adminOrigin = (shop: string, env = shopifyEnv()): string => {
  if (isTestShop(shop, env)) return `${env.testBaseUrl}/${shop}`
  if (!REAL_SHOP.test(shop)) throw new Error(`refusing to contact '${shop}': not a Shopify domain`)
  return `https://${shop}`
}

export const graphqlUrl = (shop: string, env = shopifyEnv()): string =>
  `${adminOrigin(shop, env)}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`

export const accessTokenUrl = (shop: string, env = shopifyEnv()): string =>
  `${adminOrigin(shop, env)}/admin/oauth/access_token`

export const authorizeUrl = (
  shop: string,
  { clientId, redirectUri, state }: { clientId: string; redirectUri: string; state: string },
  env = shopifyEnv()
): string => {
  const q = new URLSearchParams({
    client_id: clientId,
    scope: SHOPIFY_SCOPES.join(","),
    redirect_uri: redirectUri,
    state,
  })
  return `${adminOrigin(shop, env)}/admin/oauth/authorize?${q.toString()}`
}

export const callbackUrl = (env = shopifyEnv()): string =>
  `${env.appUrl}/ubid/shopify/callback`
