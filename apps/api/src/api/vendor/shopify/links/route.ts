import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sellerIdFrom } from "../../../../lib/ubid-import/seller"

/**
 * GET /vendor/shopify/links?source_id=…
 *
 * What the seller sees for each synced listing: where it came from, what uBid
 * currently sells it for, and which fields Shopify still owns. A field the
 * seller pinned is reported as pinned rather than silently differing.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) return res.status(400).json({ message: "x-seller-id header is required" })
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const sourceId = (req.query.source_id as string) || null

  const { rows } = await knex.raw(
    `SELECT l.id, l.source_id, l.external_product_id, l.external_variant_id,
            l.canonical_product_id, l.variant_id, l.seller_offer_id,
            l.sync_status, l.overrides, l.applied, l.last_error, l.last_synced_at,
            o.sku,
            p.title AS product_title,
            (SELECT pr.amount::numeric FROM price pr
               JOIN price_rule r ON r.price_id = pr.id AND r.attribute='offer_id'
                                AND r.value = l.seller_offer_id AND r.deleted_at IS NULL
              WHERE pr.currency_code='php' AND pr.deleted_at IS NULL LIMIT 1) AS php_price,
            (SELECT il.stocked_quantity FROM offer_inventory_item oii
               JOIN inventory_level il ON il.inventory_item_id = oii.inventory_item_id
                                      AND il.deleted_at IS NULL
              WHERE oii.offer_id = l.seller_offer_id AND oii.deleted_at IS NULL LIMIT 1) AS quantity
       FROM ubid_source_link l
       LEFT JOIN offer o ON o.id = l.seller_offer_id AND o.deleted_at IS NULL
       LEFT JOIN product p ON p.id = l.canonical_product_id AND p.deleted_at IS NULL
      WHERE l.seller_id = :s ${sourceId ? "AND l.source_id = :src" : ""}
      ORDER BY l.created_at DESC LIMIT 500`,
    sourceId ? { s: sellerId, src: sourceId } : { s: sellerId })

  for (const r of rows as any[]) {
    const pinned = Object.keys(r.overrides || {})
    r.fields = {
      price: pinned.includes("price") ? "Overridden on uBid" : "Synced from Shopify",
      quantity: pinned.includes("quantity") ? "Overridden on uBid" : "Synced from Shopify",
    }
  }
  res.json({ links: rows })
}
