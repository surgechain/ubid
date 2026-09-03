import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sellerIdFrom } from "../../../../lib/ubid-import/seller"

/**
 * GET /vendor/shopify/sources — this seller's connected stores.
 *
 * credentials_ref is not in the projection and never will be: the Seller Center
 * has no use for it and the browser has no business holding a pointer to a
 * token.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) return res.status(400).json({ message: "x-seller-id header is required" })
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await knex.raw(
    `SELECT s.id, s.kind, s.label, s.external_ref AS shop, s.sync_state, s.sync_detail,
            s.scopes, s.api_version, s.source_currency, s.last_synced_at, s.last_reconciled_at,
            s.created_at,
            (SELECT count(*)::int FROM ubid_source_link l
              WHERE l.source_id = s.id AND l.sync_status = 'linked') AS linked_items,
            (SELECT count(*)::int FROM ubid_source_link l
              WHERE l.source_id = s.id AND l.sync_status = 'source_deleted') AS removed_items
       FROM ubid_import_source s
      WHERE s.seller_id = :s AND s.kind = 'shopify' AND s.deleted_at IS NULL
      ORDER BY s.created_at DESC`,
    { s: sellerId })
  res.json({ sources: rows })
}
