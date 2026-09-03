import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { callbackUrl, normaliseShopDomain, SHOPIFY_API_VERSION, shopifyEnv } from "../../../../lib/ubid-shopify/config"
import { shopInfo } from "../../../../lib/ubid-shopify/client"
import { consumeState, exchangeCode, missingScopes } from "../../../../lib/ubid-shopify/oauth"
import { putSecret } from "../../../../lib/ubid-shopify/secrets"
import { upsertSource } from "../../../../lib/ubid-shopify/sources"
import { verifyOauthHmac } from "../../../../lib/ubid-shopify/signing"
import { ensureWebhooks } from "../../../../lib/ubid-shopify/webhooks"

/**
 * GET /ubid/shopify/callback — where Shopify sends the merchant back.
 *
 * This endpoint is public, because Shopify redirects a browser here and cannot
 * carry a Seller Center session. Its authority therefore comes from two things
 * and nothing else: the HMAC Shopify signs the query with, and our own
 * single-use `state` row, which is what says *which seller* this belongs to.
 * A missing session is not a reason to trust the `shop` parameter.
 */
const back = (res: MedusaResponse, env: ReturnType<typeof shopifyEnv>, path: string) =>
  res.redirect(`${env.appUrl.replace(/\/$/, "")}${path}`)

export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const env = shopifyEnv()
  const q = req.query as Record<string, any>
  const shop = normaliseShopDomain(q.shop, env)

  if (!shop) return back(res, env, "/seller/import?shopify=invalid_shop")
  if (!verifyOauthHmac(q, env.apiSecret)) {
    return back(res, env, "/seller/import?shopify=bad_signature")
  }
  if (!q.code) return back(res, env, "/seller/import?shopify=no_code")

  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const claim = await consumeState(knex, q.state, shop)
  // No claim means the state was forged, expired, already used, or belongs to a
  // different shop. All four are the same answer: we do not know who this is.
  if (!claim) return back(res, env, "/seller/import?shopify=expired")

  try {
    const { access_token, scope } = await exchangeCode(shop, String(q.code))
    const missing = missingScopes(scope)
    if (missing.length) {
      return back(res, env, `/seller/import?shopify=missing_scopes&need=${encodeURIComponent(missing.join(","))}`)
    }

    const creds = { shop, token: access_token }
    const info = await shopInfo(creds)

    const ref = await putSecret(knex, {
      kind: "shopify_access_token", sellerId: claim.seller_id, value: access_token,
    })
    const source = await upsertSource(knex, {
      sellerId: claim.seller_id, shop, label: info.name || shop,
      credentialsRef: ref, scopes: scope, apiVersion: SHOPIFY_API_VERSION,
      currency: (info.currencyCode || "").toLowerCase(),
      createdBy: claim.created_by,
    })

    const hooks = await ensureWebhooks(creds, callbackUrl(env).replace("/callback", "/webhook"))
    if (hooks.failed.length) {
      await knex.raw(
        `UPDATE ubid_import_source SET sync_detail=:d, updated_at=now() WHERE id=:id`,
        { d: `webhooks not registered: ${hooks.failed.map((f) => f.topic).join(", ")}`, id: source.id })
    }

    return back(res, env, `/seller/import?shopify=connected&source=${source.id}`)
  } catch (e: any) {
    return back(res, env, `/seller/import?shopify=error&message=${encodeURIComponent(String(e?.message || e).slice(0, 120))}`)
  }
}
