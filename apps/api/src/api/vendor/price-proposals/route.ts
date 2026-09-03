import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sellerIdFrom } from "../../../lib/ubid-import/seller"
import { expireDue, listForSeller, offerContext } from "../../../lib/ubid-proposals/repo"

/**
 * GET /vendor/price-proposals — the seller's negotiation queue.
 *
 * Shows units remaining and how many acceptances already stand against them,
 * because acceptance does not reserve stock: a seller may accept more than they
 * can supply, and should be able to see that before they do.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  await expireDue(knex)
  const rows = await listForSeller(knex, sellerId)

  const contexts = new Map<string, any>()
  for (const r of rows) {
    if (!contexts.has(r.offer_id)) contexts.set(r.offer_id, await offerContext(knex, r.offer_id))
  }
  const { rows: outstanding } = await knex.raw(
    `SELECT offer_id, COALESCE(SUM(quantity),0)::int AS units
       FROM ubid_price_proposal
      WHERE seller_id = :s AND status = 'ACCEPTED' GROUP BY offer_id`, { s: sellerId })
  const accepted = new Map(outstanding.map((o: any) => [o.offer_id, o.units]))

  res.json({
    price_proposals: rows.map((p) => {
      const ctx = contexts.get(p.offer_id)
      return {
        id: p.id, thread_id: p.thread_id, version: p.version, offer_id: p.offer_id,
        customer_id: p.customer_id, proposed_by: p.proposed_by,
        amount: Number(p.amount), currency_code: p.currency_code, quantity: p.quantity,
        status: p.status, expires_at: p.expires_at,
        purchasable_until: p.entitlement_expires_at, order_id: p.order_id,
        listed_price: ctx?.base_amount != null ? Number(ctx.base_amount) : null,
        units_available: ctx ? Number(ctx.available) : null,
        units_promised: accepted.get(p.offer_id) ?? 0,
      }
    }),
    count: rows.length,
  })
}
