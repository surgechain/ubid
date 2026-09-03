import crypto from "crypto"
import {
  accessTokenUrl, authorizeUrl, callbackUrl, normaliseShopDomain,
  SHOPIFY_API_VERSION, SHOPIFY_SCOPES, shopifyEnv,
} from "./config"
import { hashState, newState } from "./signing"

/**
 * Authorization code grant (ruling 9, verified: token exchange and managed
 * installation are for apps embedded in the Shopify admin; uBid's connector is
 * driven from the uBid Seller Center, so it is a standalone app).
 */

const id = (p: string) => `${p}_${crypto.randomBytes(12).toString("hex")}`

/** Ten minutes is longer than any honest merchant needs and short enough that a
 *  leaked link is worthless by the time it is found. */
const STATE_TTL_MS = 10 * 60 * 1000

export const beginInstall = async (
  knex: any,
  { sellerId, shop, createdBy, returnTo }:
  { sellerId: string; shop: string; createdBy: string | null; returnTo?: string | null }
) => {
  const env = shopifyEnv()
  if (!env.apiKey || !env.apiSecret) {
    throw new Error("SHOPIFY_API_KEY / SHOPIFY_API_SECRET are not configured")
  }
  const domain = normaliseShopDomain(shop, env)
  if (!domain) throw new Error("that does not look like a Shopify store address")

  const { state, hash } = newState()
  await knex.raw(
    `INSERT INTO ubid_oauth_state (id, state_hash, seller_id, shop_domain, created_by, return_to, expires_at)
     VALUES (:id,:h,:s,:d,:by,:rt, now() + interval '10 minutes')`,
    { id: id("uioas"), h: hash, s: sellerId, d: domain, by: createdBy, rt: returnTo ?? null })

  return {
    shop: domain,
    authorize_url: authorizeUrl(domain, {
      clientId: env.apiKey,
      redirectUri: callbackUrl(env),
      state,
    }, env),
    scopes: SHOPIFY_SCOPES,
    api_version: SHOPIFY_API_VERSION,
    expires_in_ms: STATE_TTL_MS,
  }
}

export interface ConsumedState {
  seller_id: string
  shop_domain: string
  created_by: string | null
  return_to: string | null
}

/**
 * Consume the state exactly once. The UPDATE is the claim: two callbacks racing
 * on the same state produce one winner, and the loser sees nothing to consume.
 */
export const consumeState = async (
  knex: any, state: unknown, shop: string
): Promise<ConsumedState | null> => {
  if (typeof state !== "string" || !state) return null
  const { rows } = await knex.raw(
    `UPDATE ubid_oauth_state SET used_at = now()
      WHERE state_hash = :h AND used_at IS NULL AND expires_at > now() AND shop_domain = :d
      RETURNING seller_id, shop_domain, created_by, return_to`,
    { h: hashState(state), d: shop })
  return rows[0] ?? null
}

export const exchangeCode = async (
  shop: string, code: string
): Promise<{ access_token: string; scope: string }> => {
  const env = shopifyEnv()
  const res = await fetch(accessTokenUrl(shop, env), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_id: env.apiKey,
      client_secret: env.apiSecret,
      code,
    }),
  })
  if (!res.ok) {
    throw new Error(`Shopify refused the authorization code (${res.status})`)
  }
  const body: any = await res.json()
  if (!body?.access_token) throw new Error("Shopify returned no access token")
  return { access_token: body.access_token, scope: body.scope || "" }
}

/**
 * A token narrower than what we asked for cannot do the job, and pretending
 * otherwise produces a connection that fails later for reasons nobody can see.
 */
export const missingScopes = (granted: string): string[] => {
  const have = new Set(granted.split(",").map((s) => s.trim()).filter(Boolean))
  return SHOPIFY_SCOPES.filter((s) => !have.has(s))
}
