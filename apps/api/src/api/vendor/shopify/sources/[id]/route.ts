import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { disconnect, findSource } from "../../../../../lib/ubid-shopify/sources"
import { requireSellerId } from "../../../../../lib/ubid-import/seller"

/** GET /vendor/shopify/sources/:id */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = requireSellerId(req, res)
  if (!sellerId) return
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const src = await findSource(knex, req.params.id, sellerId)
  if (!src) return res.status(404).json({ message: "Shopify connection not found" })
  const { credentials_ref, ...safe } = src
  res.json({ source: safe })
}

/**
 * DELETE /vendor/shopify/sources/:id — the seller disconnects.
 *
 * Ruling 7: synchronisation stops and the credential is destroyed. Listings,
 * canonical products and order history are untouched, because a merchant
 * leaving an integration is not a merchant leaving the marketplace.
 */
export const DELETE = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = requireSellerId(req, res)
  if (!sellerId) return
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const src = await findSource(knex, req.params.id, sellerId)
  if (!src) return res.status(404).json({ message: "Shopify connection not found" })
  await disconnect(knex, src, "disconnected by the seller")
  res.json({ id: src.id, object: "shopify-source", disconnected: true })
}
