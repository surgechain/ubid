/**
 * The production allocation loader (ADR-009 §4.4, Section B).
 *
 * Turns a verified provider capture event into the `AllocationInput` the frozen
 * financial core expects. This is the only place provider money meets uBid
 * order economics, and it is deliberately the narrowest possible bridge: it
 * reads orders, it does not compute money. The arithmetic stays in `allocate`.
 *
 * Two things it must never do.
 *
 * It must not take the seller split from the provider. The provider knows an
 * amount; it has never seen which seller sold what. The split comes from the
 * orders, which is why a negotiated Deal Check price needs no special handling
 * here at all — it is already the item's subtotal by the time an order exists.
 *
 * It must not paper over a mismatch. If the captured amount does not equal the
 * marketplace economics to the centavo, `allocate` refuses and the event stays
 * PENDING rather than posting a ledger that does not balance. Reconciling by
 * adjusting one side to match the other is how unexplainable remainders are
 * born.
 */

import type { AllocationInput } from "./allocation"

export class AllocationLoadError extends Error {}

/** The subset of Medusa's query graph this needs. Injected so it is testable. */
export type QueryGraph = {
  graph: (args: {
    entity: string
    fields: string[]
    filters?: Record<string, unknown>
  }) => Promise<{ data: Array<Record<string, unknown>> }>
}

type CaptureEvent = {
  reference_id: string
  payment_id?: string | null
  order_group_id?: string | null
  currency_code?: string
  amount?: string | number
}

const asString = (v: unknown): string | undefined =>
  typeof v === "string" && v.length ? v : undefined

/**
 * Resolve the orders a captured payment belongs to.
 *
 * Resolution goes payment → payment collection → cart → orders, the same path
 * the vendor refund guard uses. That is deliberate: a multi-seller cart has one
 * shared payment collection, so the cart is the only thing that knows about all
 * of the split orders, and reusing the proven path means both places agree on
 * what "this payment's orders" means.
 */
const ordersForPayment = async (
  query: QueryGraph,
  paymentId: string
): Promise<string[]> => {
  const { data: payments } = await query.graph({
    entity: "payment",
    fields: ["id", "payment_collection.cart.id"],
    filters: { id: paymentId },
  })

  const cartId = asString(
    (payments[0] as { payment_collection?: { cart?: { id?: string } } } | undefined)
      ?.payment_collection?.cart?.id
  )
  if (!cartId) {
    return []
  }

  const { data: links } = await query.graph({
    entity: "order_cart",
    fields: ["order_id"],
    filters: { cart_id: cartId },
  })

  return links
    .map((l) => asString((l as { order_id?: string }).order_id))
    .filter((id): id is string => Boolean(id))
}

export const createAllocationLoader =
  (query: QueryGraph) =>
  async (event: CaptureEvent): Promise<AllocationInput | null> => {
    const paymentId = asString(event.payment_id)
    if (!paymentId) {
      // Without uBid's own payment id the event cannot be tied to orders, and
      // guessing from the amount would attach money to the wrong cart.
      throw new AllocationLoadError(
        `Capture ${event.reference_id} carries no uBid payment id; it cannot be attributed to orders`
      )
    }

    const orderIds = await ordersForPayment(query, paymentId)
    if (!orderIds.length) {
      // Retryable rather than fatal: the orders may not be visible yet if the
      // capture webhook has overtaken cart completion.
      return null
    }

    const { data: orders } = await query.graph({
      entity: "order",
      fields: [
        "id",
        "currency_code",
        "seller.id",
        "items.id",
        "items.subtotal",
        "items.tax_total",
        "shipping_methods.id",
        "shipping_methods.subtotal",
        "shipping_methods.tax_total",
      ],
      filters: { id: orderIds },
    })

    if (orders.length !== orderIds.length) {
      return null
    }

    type OrderRow = {
      id: string
      currency_code: string
      seller?: { id?: string } | null
      items?: Array<{ id: string; subtotal: string | number; tax_total?: string | number | null }> | null
      shipping_methods?: Array<{
        id: string
        subtotal: string | number
        tax_total?: string | number | null
      }> | null
    }

    const rows = orders as unknown as OrderRow[]

    const shaped = rows.map((order) => {
      const sellerId = asString(order.seller?.id)
      if (!sellerId) {
        // An order with no seller cannot be credited to anybody. Refusing is
        // the only safe answer: posting it would either lose the money or
        // attribute it to whichever seller happened to be first.
        throw new AllocationLoadError(
          `Order ${order.id} has no seller; a capture cannot be attributed`
        )
      }
      return {
        id: order.id,
        currency_code: order.currency_code,
        seller_id: sellerId,
        items: (order.items ?? []).map((i) => ({
          id: i.id,
          subtotal: i.subtotal,
          tax_total: i.tax_total ?? 0,
        })),
        shipping_methods: (order.shipping_methods ?? []).map((s) => ({
          id: s.id,
          subtotal: s.subtotal,
          tax_total: s.tax_total ?? 0,
        })),
      }
    })

    const itemIds = shaped.flatMap((o) => o.items.map((i) => i.id))
    const shippingIds = shaped.flatMap((o) => o.shipping_methods.map((s) => s.id))

    // Commission is read, never recomputed. The rate resolution already ran at
    // checkout; recomputing here could disagree with what the buyer was shown.
    const { data: commissionLines } = await query.graph({
      entity: "commission_line",
      fields: ["item_id", "shipping_method_id", "amount"],
      filters: {
        $or: [{ item_id: itemIds }, { shipping_method_id: shippingIds }],
      },
    })

    if (event.amount === undefined || event.amount === null) {
      throw new AllocationLoadError(
        `Capture ${event.reference_id} states no amount; nothing can be reconciled against it`
      )
    }

    return {
      order_group_id: asString(event.order_group_id) ?? null,
      payment_id: paymentId,
      currency_code: (event.currency_code ?? shaped[0].currency_code).toLowerCase(),
      payment_amount: event.amount,
      orders: shaped,
      commission_lines: commissionLines as unknown as Array<{
        item_id?: string | null
        shipping_method_id?: string | null
        amount: string | number
      }>,
    }
  }
