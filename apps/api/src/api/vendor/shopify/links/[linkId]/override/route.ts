import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { pinOverride } from "../../../../../../lib/ubid-shopify/links"
import { setOfferPhpPrice, setOfferStock } from "../../../../../../lib/ubid-shopify/offer-writes"
import { requireSellerId } from "../../../../../../lib/ubid-import/seller"

const FIELDS = new Set(["price", "quantity"])

/**
 * POST /vendor/shopify/links/:linkId/override  { field, value }
 *
 * Ruling 6. The seller's value is applied to uBid and pinned in the same
 * action, so the next synchronisation finds an explicit intent rather than an
 * unexplained difference. This is also how a PHP price is supplied for a store
 * that does not trade in pesos — the connector never invents one.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = requireSellerId(req, res)
  if (!sellerId) return
  const { linkId } = req.params
  const { field, value } = (req.body as any) || {}
  if (!FIELDS.has(field)) {
    return res.status(400).json({ message: "field must be price or quantity" })
  }
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) {
    return res.status(400).json({ message: "value must be a number of zero or more" })
  }
  if (field === "price" && n <= 0) {
    return res.status(400).json({ message: "a price must be greater than zero" })
  }

  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_source_link WHERE id=:id AND seller_id=:s`, { id: linkId, s: sellerId })
  if (!rows.length) return res.status(404).json({ message: "Link not found" })
  const link = rows[0]
  if (!link.seller_offer_id) {
    return res.status(409).json({ message: "This item is not on uBid yet, so there is nothing to override" })
  }

  if (field === "price") await setOfferPhpPrice(req.scope, knex, link.seller_offer_id, n)
  else await setOfferStock(req.scope, knex, link.seller_offer_id, n)

  await pinOverride(knex, link.id, field, n, "seller",
    (req as any).auth_context?.actor_id ?? null)
  res.json({ link_id: link.id, field, value: n, status: "Overridden on uBid" })
}
