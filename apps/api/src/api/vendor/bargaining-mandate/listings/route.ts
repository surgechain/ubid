import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sellerIdFrom } from "../../../../lib/ubid-import/seller"

/**
 * GET /vendor/bargaining-mandate/listings
 *
 * The seller's listings with the price buyers actually see, which is what the
 * bargaining page needs to talk to a merchant in their own terms. The vendor
 * offers list does not carry prices, and a page about pricing that shows a dash
 * where the price should be is not usable.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await knex.raw(
    `SELECT o.id,
            COALESCE(p.title, v.title, o.sku) AS title,
            v.title AS variant_title,
            (SELECT pr.amount::numeric FROM price pr
               JOIN price_rule r ON r.price_id = pr.id AND r.attribute = 'offer_id'
                                AND r.value = o.id AND r.deleted_at IS NULL
              WHERE pr.deleted_at IS NULL AND pr.currency_code = 'php'
                AND pr.price_list_id IS NULL LIMIT 1) AS public_price,
            (SELECT m.authority_mode FROM ubid_bargaining_mandate m
              WHERE m.offer_id = o.id AND m.status <> 'superseded' LIMIT 1) AS authority_mode
       FROM offer o
       LEFT JOIN product_variant v ON v.id = o.variant_id
       LEFT JOIN product p ON p.id = v.product_id
      WHERE o.seller_id = :s AND o.deleted_at IS NULL
      ORDER BY p.title NULLS LAST, o.created_at
      LIMIT 100`, { s: sellerId })
  res.json({
    listings: (rows ?? [])
      .filter((r: any) => r.public_price != null)
      .map((r: any) => ({
        id: r.id,
        title: r.variant_title ? `${r.title} — ${r.variant_title}` : r.title,
        public_price: Number(r.public_price),
        bargaining_on: r.authority_mode && r.authority_mode !== "none",
      })),
  })
}
