import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { sellerIdFrom } from "../../../../../lib/ubid-import/seller"
import { OriginRejected, updatePickupAddress } from "../../../../../lib/ubid-shipping/repo"

/**
 * Editing an origin clears its carrier confirmation — the address that was
 * verified is not the address now stored. Enforced in the repo's UPDATE rather
 * than here, so it holds for every caller.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  }
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  try {
    const updated = await updatePickupAddress(knex, sellerId, req.params.id, (req.body ?? {}) as any)
    // Another seller's address is not "forbidden", it is not found: the query
    // is scoped, so this route cannot even observe that it exists.
    if (!updated) return res.status(404).json({ message: "pickup address not found" })
    res.json({ pickup_address: updated })
  } catch (e) {
    if (e instanceof OriginRejected) {
      return res.status(400).json({ message: e.message, missing: e.missing })
    }
    throw e
  }
}
