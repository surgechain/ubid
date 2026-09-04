import { MedusaContainer } from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  MedusaError,
} from "@medusajs/framework/utils"

/**
 * Server-side refund authority for a vendor (ADR-008 §3.1, ruling 2).
 *
 * A cart that spans several sellers has ONE payment collection, so the payment
 * itself carries no seller. The guard this replaces exploited that: it checked
 * only that the caller owned *one of the cart's orders* and then let the caller
 * name any amount, so in a two-seller cart either seller could refund the whole
 * payment -- including the other seller's money.
 *
 * The rule here is that a caller-supplied amount is a REQUEST. Authority is
 * derived from that seller's own order, on the server, and a request above it
 * is refused rather than trimmed: silently capping would tell the caller their
 * refund succeeded at a different number than they asked for.
 */

export type RefundAuthority = {
  order_id: string
  currency_code: string
  /** What this seller may still have refunded, in minor units. */
  refundable_minor: number
  /** Same bound in the decimal major units the payment API speaks. */
  refundable: number
}

const MINOR_EXPONENT: Record<string, number> = { php: 2, usd: 2, eur: 2 }

const toMinor = (amount: string | number, currencyCode: string): number => {
  const exp = MINOR_EXPONENT[currencyCode.toLowerCase()]
  if (exp === undefined) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      `Refunds in ${currencyCode.toUpperCase()} are not supported: its minor-unit exponent is undeclared.`
    )
  }
  const raw = String(amount).trim()
  if (!/^-?\d+(\.\d+)?$/.test(raw)) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, `Not a decimal amount: '${raw}'`)
  }
  const negative = raw.startsWith("-")
  const [whole, fraction = ""] = raw.replace(/^-/, "").split(".")
  if (fraction.length > exp && /[^0]/.test(fraction.slice(exp))) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `${raw} ${currencyCode.toUpperCase()} carries more precision than the currency holds.`
    )
  }
  const minor = Number(`${whole}${(fraction + "0".repeat(exp)).slice(0, exp)}`)
  return negative ? -minor : minor
}

/**
 * Resolve how much of a shared payment this seller may refund.
 *
 * Throws NOT_FOUND when the seller has no order on the payment -- deliberately
 * the same shape of error the old guard raised for an unrelated payment, so a
 * caller cannot use the refund endpoint to probe which payments exist.
 */
export const resolveSellerRefundAuthority = async (
  scope: MedusaContainer,
  sellerId: string,
  paymentId: string
): Promise<RefundAuthority> => {
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)

  const {
    data: [payment],
  } = await query.graph({
    entity: "payment",
    filters: { id: paymentId },
    fields: ["id", "currency_code", "payment_collection.cart.id"],
  })

  const cartId = (
    payment as { payment_collection?: { cart?: { id?: string } | null } | null } | undefined
  )?.payment_collection?.cart?.id

  if (!cartId) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Payment with id: ${paymentId} was not found`
    )
  }

  const { data: orderCartLinks } = await query.graph({
    entity: "order_cart",
    filters: { cart_id: cartId },
    fields: ["order_id"],
  })

  const orderIds = orderCartLinks
    .map((link) => (link as { order_id?: string }).order_id)
    .filter((id): id is string => Boolean(id))

  if (!orderIds.length) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Payment with id: ${paymentId} was not found`
    )
  }

  // The seller's OWN order among the cart's split orders. This is the whole of
  // the fix: authority is scoped to one order, not to the shared payment.
  const {
    data: [sellerOrderLink],
  } = await query.graph({
    entity: "order_seller",
    filters: { seller_id: sellerId, order_id: orderIds },
    fields: ["seller_id", "order_id"],
  })

  const sellerOrderId = (sellerOrderLink as { order_id?: string } | undefined)?.order_id
  if (!sellerOrderId) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Payment with id: ${paymentId} was not found`
    )
  }

  const {
    data: [order],
  } = await query.graph({
    entity: "order",
    filters: { id: sellerOrderId },
    fields: ["id", "total", "currency_code"],
  })

  if (!order) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Payment with id: ${paymentId} was not found`
    )
  }

  const currency = String((order as { currency_code: string }).currency_code).toLowerCase()
  const orderTotalMinor = toMinor(String((order as { total: string | number }).total), currency)

  // Refunds already taken against THIS seller's order. Read from the uBid
  // ledger, which is the only place a refund is attributed to a seller -- the
  // Medusa refund row hangs off the shared payment and cannot say whose it was.
  // Absent ledger is treated as absent, never as zero-by-assumption: if the
  // table is missing the query throws and the refund is refused.
  const knex = scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await knex.raw(
    `SELECT COALESCE(SUM(-amount_minor), 0)::bigint AS refunded
       FROM ubid_ledger_entry
      WHERE seller_id = ? AND order_id = ? AND kind IN ('REFUND','CHARGEBACK')`,
    [sellerId, sellerOrderId]
  )
  const alreadyRefundedMinor = Number(rows?.[0]?.refunded ?? 0)

  const refundableMinor = Math.max(0, orderTotalMinor - alreadyRefundedMinor)

  return {
    order_id: sellerOrderId,
    currency_code: currency,
    refundable_minor: refundableMinor,
    refundable: refundableMinor / 100,
  }
}

/**
 * Assert a requested refund is within the seller's authority.
 *
 * An omitted amount is refused rather than defaulted. The previous behaviour
 * treated "no amount" as "refund the entire shared payment", which is how a
 * missing field became a cross-seller refund.
 */
export const assertRefundWithinAuthority = (
  authority: RefundAuthority,
  requestedAmount: number | undefined
): number => {
  if (requestedAmount === undefined || requestedAmount === null) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `A refund must state an amount. The maximum you may refund on order ${authority.order_id} is ${authority.refundable}.`
    )
  }
  if (!(requestedAmount > 0)) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `Refund amount must be positive, got ${requestedAmount}.`
    )
  }

  const requestedMinor = toMinor(String(requestedAmount), authority.currency_code)
  if (requestedMinor > authority.refundable_minor) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      `Refund of ${requestedAmount} exceeds this seller's refundable amount of ${authority.refundable} on order ${authority.order_id}.`
    )
  }

  return requestedMinor
}
