import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { markPurchased } from "../lib/ubid-proposals/service"

/**
 * An entitlement is single-use. Once an order consumes the negotiated price the
 * proposal is terminal and the price list is deactivated, so the same accepted
 * offer cannot be bought twice.
 *
 * Driven by the order event rather than the checkout workflow so the frozen
 * split-order path stays untouched.
 */
export default async function priceProposalConsume({ event, container }: SubscriberArgs<any>) {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const ids: string[] = []
  const d = event.data ?? {}
  if (Array.isArray(d)) ids.push(...d.map((x: any) => x?.id).filter(Boolean))
  if (d.id) ids.push(d.id)
  if (Array.isArray(d.order_ids)) ids.push(...d.order_ids)
  if (!ids.length) return

  for (const orderId of ids) {
    const { rows } = await knex.raw(
      `SELECT DISTINCT p.*
         FROM ubid_price_proposal p
         JOIN order_line_item oli ON oli.variant_id = p.variant_id
         JOIN order_item oi ON oi.item_id = oli.id AND oi.order_id = :o
         JOIN "order" ord ON ord.id = oi.order_id AND ord.customer_id = p.customer_id
        WHERE p.status = 'ACCEPTED'`, { o: orderId })
    for (const p of rows) {
      await markPurchased(container, knex, p, orderId)
    }
  }
}

export const config: SubscriberConfig = { event: ["order.placed", "order-group.placed"] }
