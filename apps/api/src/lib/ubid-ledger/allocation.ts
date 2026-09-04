/**
 * Deterministic seller allocation (ADR-008, ruling 3).
 *
 * The defect this replaces read `payment.captures` during authorisation and
 * allocated each seller a share *proportional to order total*. Two things were
 * wrong with that. It ran at a lifecycle point where `captures` is empty under
 * every realistic provider, so it silently produced nothing. And proportional
 * allocation is the wrong idea even when it runs: the cart has already been
 * split into one order per seller, so each seller's economics are known
 * exactly. There is nothing to apportion.
 *
 * A provider capture confirms that money moved. It does not decide which seller
 * economically owns which peso. That is decided here, from the orders.
 */

import { MoneyPrecisionError, sumMinor, toMinor } from "./money"
import type { OrderGroupAllocation, SellerAllocation } from "./types"

export class AllocationError extends Error {}

type OrderLike = {
  id: string
  currency_code: string
  seller_id: string
  /** Item lines belonging to this seller's order. */
  items: Array<{ id: string; subtotal: string | number; tax_total?: string | number | null }>
  shipping_methods: Array<{ id: string; subtotal: string | number; tax_total?: string | number | null }>
}

type CommissionLineLike = {
  item_id?: string | null
  shipping_method_id?: string | null
  amount: string | number
}

export type AllocationInput = {
  order_group_id: string | null
  payment_id: string
  currency_code: string
  /** What the buyer actually paid. */
  payment_amount: string | number
  orders: OrderLike[]
  commission_lines: CommissionLineLike[]
}

/**
 * Pure. Takes order economics, returns each seller's exact share.
 *
 * Reconciliation is not a report produced afterwards -- it is a precondition.
 * If the seller shares do not sum to the captured amount, this throws rather
 * than writing a ledger that does not balance. A ledger that is allowed to be
 * wrong is not a ledger.
 */
export const allocate = (input: AllocationInput): OrderGroupAllocation => {
  const currency = input.currency_code.toLowerCase()
  const paymentMinor = toMinor(input.payment_amount, currency)

  if (paymentMinor <= 0) {
    throw new AllocationError(`Captured amount must be positive, got ${paymentMinor} minor units`)
  }
  if (!input.orders.length) {
    throw new AllocationError(`Payment ${input.payment_id} has no seller orders to attribute to`)
  }

  const commissionByItem = new Map<string, number>()
  const commissionByShipping = new Map<string, number>()
  for (const line of input.commission_lines) {
    const amount = toMinor(line.amount, currency)
    if (line.item_id) {
      commissionByItem.set(line.item_id, (commissionByItem.get(line.item_id) ?? 0) + amount)
    } else if (line.shipping_method_id) {
      commissionByShipping.set(
        line.shipping_method_id,
        (commissionByShipping.get(line.shipping_method_id) ?? 0) + amount
      )
    }
  }

  const seen = new Set<string>()
  const sellers: SellerAllocation[] = input.orders.map((order) => {
    if (order.currency_code.toLowerCase() !== currency) {
      throw new AllocationError(
        `Order ${order.id} is in ${order.currency_code} but the payment is in ${currency}. Mixed-currency groups are not supported.`
      )
    }
    // One order per seller is the invariant the split relies on. Two orders for
    // the same seller would make the refundable cap in refundable.ts ambiguous.
    if (seen.has(order.seller_id)) {
      throw new AllocationError(`Seller ${order.seller_id} appears on two orders in one payment`)
    }
    seen.add(order.seller_id)

    const grossMinor = sumMinor(
      order.items.map((i) => toMinor(i.subtotal, currency) + toMinor(i.tax_total ?? 0, currency))
    )
    const shippingMinor = sumMinor(
      order.shipping_methods.map(
        (s) => toMinor(s.subtotal, currency) + toMinor(s.tax_total ?? 0, currency)
      )
    )
    const commissionMinor = sumMinor([
      ...order.items.map((i) => commissionByItem.get(i.id) ?? 0),
      ...order.shipping_methods.map((s) => commissionByShipping.get(s.id) ?? 0),
    ])

    if (commissionMinor < 0) {
      throw new AllocationError(`Negative commission on order ${order.id}`)
    }
    if (commissionMinor > grossMinor + shippingMinor) {
      throw new AllocationError(
        `Commission ${commissionMinor} exceeds seller economics ${grossMinor + shippingMinor} on order ${order.id}`
      )
    }

    return {
      seller_id: order.seller_id,
      order_id: order.id,
      currency_code: currency,
      gross_minor: grossMinor,
      shipping_minor: shippingMinor,
      commission_minor: commissionMinor,
    }
  })

  const attributed = sumMinor(sellers.map((s) => s.gross_minor + s.shipping_minor))
  if (attributed !== paymentMinor) {
    // The remainder is named in the error. An unexplained rounding difference
    // is exactly the thing this whole design exists to make impossible.
    throw new AllocationError(
      `Allocation does not reconcile: buyer paid ${paymentMinor} minor units, seller economics total ${attributed}, remainder ${paymentMinor - attributed}. Refusing to write an unbalanced ledger.`
    )
  }

  return {
    order_group_id: input.order_group_id,
    payment_id: input.payment_id,
    currency_code: currency,
    payment_minor: paymentMinor,
    sellers,
  }
}

export { MoneyPrecisionError }
