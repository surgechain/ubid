import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sellerIdFrom } from "../../../../../lib/ubid-import/seller"
import { accept, counter, decline, ProposalError } from "../../../../../lib/ubid-proposals/service"

/** POST /vendor/price-proposals/:id/counter */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const body = (req.body ?? {}) as any
  try {
    const p =
      "counter" === "accept"
        ? await accept(req.scope, knex, req.params.id, { type: "seller", id: sellerId })
        : "counter" === "counter"
        ? await counter(knex, req.params.id, { type: "seller", id: sellerId },
                        Number(body.amount), body.quantity != null ? Number(body.quantity) : undefined)
        : await decline(knex, req.params.id, sellerId, body.reason)
    res.json({
      price_proposal: {
        id: p.id, thread_id: p.thread_id, version: p.version, status: p.status,
        amount: Number(p.amount), quantity: p.quantity,
        purchasable_until: p.entitlement_expires_at,
      },
    })
  } catch (e: any) {
    if (e instanceof ProposalError) return res.status(e.status).json({ message: e.message })
    throw e
  }
}
