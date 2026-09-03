import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { fetchProduct, ShopifyAuthError, shopInfo } from "../../../../lib/ubid-shopify/client"
import { normaliseShopDomain, shopifyEnv } from "../../../../lib/ubid-shopify/config"
import { findLinkByInventoryItem } from "../../../../lib/ubid-shopify/links"
import { rowsFromProduct } from "../../../../lib/ubid-shopify/normalise"
import { credsFor, disconnect, findSourceByShop, redact, setSyncState } from "../../../../lib/ubid-shopify/sources"
import { verifyWebhookHmac } from "../../../../lib/ubid-shopify/signing"
import { applyRow, deletedByExternalProduct } from "../../../../lib/ubid-shopify/sync"

/**
 * POST /ubid/shopify/webhook — every topic, one endpoint.
 *
 * Three rules this endpoint exists to enforce:
 *
 * 1. An unsigned or badly signed delivery is answered 401 and does nothing.
 *    Shopify requires it, and it is also the only thing standing between this
 *    public URL and anyone who can guess it.
 *
 * 2. A delivery is a *hint*. Nothing here treats the payload as the new truth;
 *    it identifies what to re-read and then reads it from the Admin API.
 *
 * 3. Delivery is at-least-once. The receipt is keyed on Shopify's own webhook
 *    id, so a redelivery collides, is acknowledged, and is not acted on twice.
 */
const ack = (res: MedusaResponse, body: Record<string, unknown>) => res.status(200).json(body)

export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const env = shopifyEnv()
  const h = req.headers as Record<string, any>
  const raw: Buffer | undefined = (req as any).rawBody

  if (!verifyWebhookHmac(raw ?? null, h["x-shopify-hmac-sha256"], env.apiSecret)) {
    // 401, per Shopify's requirement for a failed HMAC. No detail: a precise
    // error is a hint to whoever is probing.
    return res.status(401).json({ message: "unauthorized" })
  }

  const topic = String(h["x-shopify-topic"] || "")
  const shop = normaliseShopDomain(h["x-shopify-shop-domain"], env)
  const webhookId = String(h["x-shopify-webhook-id"] || "")
  if (!topic || !shop || !webhookId) {
    return res.status(400).json({ message: "missing webhook headers" })
  }

  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  let payload: any = {}
  try { payload = JSON.parse(raw!.toString("utf8") || "{}") } catch { payload = {} }

  const source = await findSourceByShop(knex, shop)

  const { rows: claimed } = await knex.raw(
    `INSERT INTO ubid_webhook_event (id, source_id, shop_domain, topic, payload)
     VALUES (:id,:src,:shop,:topic,:p)
     ON CONFLICT (id) DO NOTHING
     RETURNING id`,
    { id: webhookId, src: source?.id ?? null, shop, topic, p: JSON.stringify(payload) })
  if (!claimed.length) {
    return ack(res, { received: true, duplicate: true })
  }

  // Acknowledge first. Shopify retires a webhook that answers slowly, and the
  // work below is a network round trip we must not make it wait for.
  ack(res, { received: true })

  const finish = async (status: string, detail?: string) => {
    await knex.raw(
      `UPDATE ubid_webhook_event SET status=:st, detail=:d, processed_at=now() WHERE id=:id`,
      { st: status, d: detail ?? null, id: webhookId })
  }

  try {
    // --- compliance topics, which must work whether or not we know the shop ---
    if (topic === "shop/redact") {
      if (source) await redact(knex, source)
      return await finish("processed", "shop data erased")
    }
    if (topic === "customers/redact" || topic === "customers/data_request") {
      // uBid's scopes are read_products, read_inventory and read_locations. No
      // customer of the merchant's store is ever read, so there is nothing to
      // hand over and nothing to erase — and saying so is the correct response.
      return await finish("processed", "uBid holds no Shopify customer data (catalogue scopes only)")
    }

    if (!source) return await finish("ignored", "no connected store for this domain")

    if (topic === "app/uninstalled") {
      await disconnect(knex, source, "the app was uninstalled in Shopify")
      return await finish("processed", "synchronisation stopped; catalogue preserved")
    }

    if (topic === "products/delete") {
      const gid = payload?.admin_graphql_api_id
        || (payload?.id ? `gid://shopify/Product/${payload.id}` : null)
      if (!gid) return await finish("ignored", "no product id in payload")
      const n = await deletedByExternalProduct(req.scope, knex, source.id, gid,
        "deleted in Shopify")
      return await finish("processed", `${n} listing(s) deactivated; canonical catalogue preserved`)
    }

    const creds = await credsFor(knex, source)
    if (!creds) {
      await setSyncState(knex, source.id, "REAUTH_REQUIRED", "no usable credential")
      return await finish("failed", "no credential")
    }

    if (topic === "products/create" || topic === "products/update") {
      const gid = payload?.admin_graphql_api_id
        || (payload?.id ? `gid://shopify/Product/${payload.id}` : null)
      if (!gid) return await finish("ignored", "no product id in payload")
      const currency = (await shopInfo(creds)).currencyCode
      const product = await fetchProduct(creds, gid)
      if (!product) {
        // Shopify says it changed but will not show it: archived or removed
        // between the delivery and the read. Treat it as gone, not as an error.
        const n = await deletedByExternalProduct(req.scope, knex, source.id, gid,
          "no longer readable in Shopify")
        return await finish("processed", `product unavailable; ${n} listing(s) deactivated`)
      }
      const rows = rowsFromProduct(product)
      const seen: string[] = []
      for (const row of rows) {
        const r = await applyRow(req.scope, knex, { source, row, shopCurrency: currency })
        seen.push(`${row.variant.id}:${r.outcome}`)
      }
      // A variant removed from a product that still exists is a deletion too.
      const live = new Set(rows.map((r) => r.variant.id))
      const { rows: links } = await knex.raw(
        `SELECT * FROM ubid_source_link
          WHERE source_id=:s AND external_product_id=:p
            AND sync_status IN ('linked','conflict','pending_review')`,
        { s: source.id, p: gid })
      let removed = 0
      for (const l of links) {
        if (l.external_variant_id && !live.has(l.external_variant_id)) {
          const { markSourceDeleted } = await import("../../../../lib/ubid-shopify/sync")
          await markSourceDeleted(req.scope, knex, l, "variant removed in Shopify")
          removed++
        }
      }
      return await finish("processed", `${seen.length} variant(s); ${removed} removed`)
    }

    if (topic === "inventory_levels/update") {
      const gid = payload?.admin_graphql_api_id
        || (payload?.inventory_item_id ? `gid://shopify/InventoryItem/${payload.inventory_item_id}` : null)
      if (!gid) return await finish("ignored", "no inventory item id in payload")
      const link = await findLinkByInventoryItem(knex, source.id, gid)
      if (!link?.external_product_id) return await finish("ignored", "inventory item is not linked")
      const currency = (await shopInfo(creds)).currencyCode
      const product = await fetchProduct(creds, link.external_product_id)
      const row = rowsFromProduct(product).find((r) => r.variant.id === link.external_variant_id)
      if (!row) return await finish("ignored", "variant no longer present")
      const r = await applyRow(req.scope, knex, { source, row, shopCurrency: currency })
      return await finish("processed", r.outcome)
    }

    if (topic === "bulk_operations/finish") {
      // The initial import polls for its own completion, so this is a signal we
      // record rather than act on. It exists so the subscription is honest.
      return await finish("processed", "bulk operation finished")
    }

    return await finish("ignored", `no handler for ${topic}`)
  } catch (e: any) {
    if (e instanceof ShopifyAuthError && source) {
      await setSyncState(knex, source.id, "REAUTH_REQUIRED", e.message)
    }
    await knex.raw(
      `UPDATE ubid_webhook_event SET status='failed', detail=:d, processed_at=now() WHERE id=:id`,
      { d: String(e?.message || e).slice(0, 400), id: webhookId })
  }
}
