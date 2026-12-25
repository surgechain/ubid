import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { sellerIdFrom } from "../../../../lib/ubid-import/seller"
import { listResponsesForSeller, responseView } from "../../../../lib/ubid-wanted/repo"
import type { SqlRunner } from "../../../../lib/ubid-wanted/types"

/**
 * D-1 · GET /vendor/wanted/responses — everything this seller has answered.
 *
 * 🔒 Scoped on `seller_id` in SQL. There is no marketplace-wide response list
 * behind any vendor door, by construction rather than by filtering.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  }
  const sql = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const limit = Number(req.query.limit)
  const responses = await listResponsesForSeller(
    sql, sellerId, Number.isFinite(limit) ? limit : 50
  )
  res.json({ wanted_responses: responses.map(responseView), count: responses.length })
}
