import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sellerIdFrom } from "../../../../lib/ubid-import/seller"
import { resolvePolicy, upsertPolicy } from "../../../../lib/ubid-proposals/policy"

/**
 * The seller's own settings. Only the seller ever reads this route: the floor
 * is their negotiating position and is never exposed on a buyer-facing surface.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const offerId = (req.query.offer_id as string) || ""
  res.json({ policy: await resolvePolicy(knex, sellerId, offerId) })
}

export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const body = (req.body ?? {}) as any
  // auto_accept_at_or_above is intentionally not accepted: automatic acceptance
  // stays inert in V1 until the owner approves it.
  const { offer_id, auto_accept_at_or_above: _inert, ...patch } = body
  await upsertPolicy(knex, sellerId, offer_id ?? null, patch)
  res.json({ policy: await resolvePolicy(knex, sellerId, offer_id ?? "") })
}
