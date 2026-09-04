import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sellerIdFrom } from "../../../../lib/ubid-import/seller"
import { assertOwnsOffer, currentMandate, sellerView, setPaused } from "../../../../lib/ubid-bargain/mandate"

/**
 * POST /vendor/bargaining-mandate/pause { paused }
 *
 * Pausing stops NEW negotiations. It never revokes an entitlement a buyer has
 * already accepted, and it never cancels a counter uBid has already made — those
 * stand until their own expiry.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const body = (req.body ?? {}) as any
  const offerId = body.offer_id ?? null
  try { await assertOwnsOffer(knex, sellerId, offerId) }
  catch (e: any) { return res.status(e?.status ?? 404).json({ message: e?.message ?? "Listing not found" }) }
  await setPaused(knex, sellerId, offerId, body.paused !== false)
  res.json({ mandate: sellerView(await currentMandate(knex, sellerId, offerId)) })
}
