import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { sellerIdFrom } from "../../../../../lib/ubid-import/seller"
import {
  responseForSeller, responseView, updateResponseForSeller, withdrawResponseForSeller,
} from "../../../../../lib/ubid-wanted/repo"
import { WantedRejected } from "../../../../../lib/ubid-wanted/validate"
import type {
  SqlRunner, UpdateWantedResponseInput,
} from "../../../../../lib/ubid-wanted/types"

/**
 * D-1 · A seller's own response: read, edit, withdraw.
 *
 * 🔒 Every handler here scopes on `seller_id` inside the query. Another
 * seller's response to the same post is NOT FOUND — this route cannot observe
 * that it exists, which is the competitor-visibility ruling enforced where it
 * cannot be bypassed rather than as a field a renderer agrees to hide.
 *
 * An answered response (ACCEPTED/DECLINED) is also not editable: the buyer must
 * not find that the offer they accepted has quietly changed price.
 */

const seller = (req: MedusaRequest, res: MedusaResponse): string | null => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
    return null
  }
  return sellerId
}

export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = seller(req, res)
  if (!sellerId) {
    return
  }
  const sql = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const response = await responseForSeller(sql, sellerId, req.params.id)
  if (!response) {
    return res.status(404).json({ message: "wanted response not found" })
  }
  res.json({ wanted_response: responseView(response) })
}

export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = seller(req, res)
  if (!sellerId) {
    return
  }
  const sql = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  try {
    const updated = await updateResponseForSeller(
      sql, sellerId, req.params.id, (req.body ?? {}) as UpdateWantedResponseInput
    )
    if (!updated) {
      return res.status(404).json({ message: "no live response of yours with that id" })
    }
    res.json({ wanted_response: responseView(updated) })
  } catch (e) {
    if (e instanceof WantedRejected) {
      return res.status(400).json({ message: e.message, fields: e.fields })
    }
    throw e
  }
}

export const DELETE = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = seller(req, res)
  if (!sellerId) {
    return
  }
  const sql = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const withdrawn = await withdrawResponseForSeller(sql, sellerId, req.params.id)
  if (!withdrawn) {
    return res.status(404).json({ message: "no live response of yours with that id" })
  }
  // Withdrawn, not deleted: `responsesForBuyer` stops returning it, so the
  // buyer's inbox is clean, while the row stays for the board's supply
  // intelligence and for the per-post cap, which counts every attempt.
  res.json({ wanted_response: responseView(withdrawn) })
}
