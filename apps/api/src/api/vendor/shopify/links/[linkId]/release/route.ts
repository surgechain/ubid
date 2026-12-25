import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { fetchProduct, ShopifyAuthError } from "../../../../../../lib/ubid-shopify/client"
import { releaseOverride, setApplied } from "../../../../../../lib/ubid-shopify/links"
import { readOfferPhpPrice, readOfferStock } from "../../../../../../lib/ubid-shopify/offer-writes"
import { rowsFromProduct } from "../../../../../../lib/ubid-shopify/normalise"
import { applyRow } from "../../../../../../lib/ubid-shopify/sync"
import { credsFor, findSource, setSyncState } from "../../../../../../lib/ubid-shopify/sources"
import { shopInfo } from "../../../../../../lib/ubid-shopify/client"
import { requireSellerId } from "../../../../../../lib/ubid-import/seller"

const FIELDS = new Set(["price", "quantity"])

/**
 * POST /vendor/shopify/links/:linkId/release  { field }
 *
 * "Use the Shopify value again." Releasing the pin is not enough on its own —
 * the seller expects the Shopify value back now, not at the next sweep — so
 * this re-reads the variant and applies it immediately.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = requireSellerId(req, res)
  if (!sellerId) return
  const { linkId } = req.params
  const { field } = (req.body as any) || {}
  if (!FIELDS.has(field)) {
    return res.status(400).json({ message: "field must be price or quantity" })
  }
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_source_link WHERE id=:id AND seller_id=:s`, { id: linkId, s: sellerId })
  if (!rows.length) return res.status(404).json({ message: "Link not found" })
  const link = rows[0]

  await releaseOverride(knex, link.id, field)

  /**
   * Clearing the pin is not sufficient. `applyRow` treats "uBid's value differs
   * from the one this connector last wrote" as a fresh human edit and pins it
   * again — so the released field would be re-pinned by the very sync meant to
   * restore it, and "Use the Shopify value again" could never take effect.
   *
   * Realigning `applied` to what uBid currently holds is what makes the release
   * real: it says the current value is no longer an unexplained divergence, so
   * the next apply is free to overwrite it with Shopify's.
   */
  if (link.seller_offer_id) {
    if (field === "price") {
      const current = await readOfferPhpPrice(knex, link.seller_offer_id)
      if (current !== null) await setApplied(knex, link.id, { price: current })
    } else {
      const levels = await readOfferStock(knex, link.seller_offer_id)
      const current = levels[0]?.stocked_quantity
      if (current !== undefined && current !== null) {
        await setApplied(knex, link.id, { quantity: current })
      }
    }
  }

  const src = await findSource(knex, link.source_id, sellerId)
  const creds = src ? await credsFor(knex, src) : null
  if (!creds || !link.external_product_id) {
    // The pin is gone either way; the value returns at the next reconciliation.
    return res.json({ link_id: link.id, field, status: "Synced from Shopify",
                      applied: false, note: "the Shopify value will return at the next sync" })
  }
  try {
    const currency = (await shopInfo(creds)).currencyCode
    const product = await fetchProduct(creds, link.external_product_id)
    const row = rowsFromProduct(product).find((r) => r.variant.id === link.external_variant_id)
    if (!row) {
      return res.json({ link_id: link.id, field, status: "Synced from Shopify", applied: false })
    }
    // The hash still records the last sync, so clear it: the change we want to
    // re-apply is one this connector already believes it has seen.
    await knex.raw(`UPDATE ubid_source_link SET last_source_hash=NULL WHERE id=:id`, { id: link.id })
    const result = await applyRow(req.scope, knex, { source: src, row, shopCurrency: currency })
    res.json({ link_id: link.id, field, status: "Synced from Shopify", applied: true, result })
  } catch (e: any) {
    if (e instanceof ShopifyAuthError && src) {
      await setSyncState(knex, src.id, "REAUTH_REQUIRED", e.message)
    }
    res.json({ link_id: link.id, field, status: "Synced from Shopify", applied: false,
               note: `Shopify could not be read just now: ${String(e?.message || e)}` })
  }
}
