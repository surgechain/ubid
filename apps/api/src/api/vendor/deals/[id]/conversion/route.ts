import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { sellerIdFrom } from "../../../../../lib/ubid-import/seller"
import {
  DealConversionRejected,
  sellerDealConversion,
  serialiseConversion,
} from "../../../../../lib/ubid-calendar/conversion"
import type { SqlRunner } from "../../../../../lib/ubid-calendar/types"

/**
 * GET /vendor/deals/:id/conversion — one of this seller's own deals.
 *
 * `:id` is the `price_list.id`.
 *
 * 🔒 Scoped to the calling seller in SQL, on the ownership link, on the offers
 * the list prices, and again inside the order sum. A deal belonging to another
 * seller is answered with 404 — the SAME answer as a deal that does not exist,
 * deliberately. A "403 forbidden" would confirm that another seller's deal
 * exists under that id, which is itself a leak.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res
      .status(400)
      .json({ message: "x-seller-id header is required for vendor routes" })
  }

  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const now = new Date()
  const id = String(req.params.id ?? "")

  try {
    const conversion = await sellerDealConversion(knex, sellerId, id, now)
    if (!conversion) {
      return res.status(404).json({ message: "Deal not found." })
    }
    res.json({
      server_now: now.toISOString(),
      deal_conversion: serialiseConversion(conversion),
    })
  } catch (e) {
    if (e instanceof DealConversionRejected) {
      return res.status(e.status).json({ message: e.message })
    }
    throw e
  }
}
