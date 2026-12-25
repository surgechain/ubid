import type { DeliverySignal, PaymentSignal, SqlRunner } from "./types"

/**
 * The two signals a referral payout waits on, each read from the one place
 * that is authoritative for it. Both reads fail CLOSED: an error, a missing
 * table or an unparseable row resolves to "not paid" / "not delivered", never
 * to an optimistic default. The cost of a false negative is a credit paid a
 * few minutes late; the cost of a false positive is paying for fraud.
 */

const asDate = (value: unknown): Date | null => {
  if (value instanceof Date) return value
  if (typeof value === "string" || typeof value === "number") {
    const d = new Date(value)
    return Number.isNaN(d.getTime()) ? null : d
  }
  return null
}

/**
 * 🔑 DELIVERY IS `ubid_shipment`, NOT MEDUSA'S FULFILLMENT.
 *
 * Medusa/Mercur also know a delivery: `fulfillment.delivered_at`, set through
 * `POST /vendor/orders/:id/fulfillments/:fulfillment_id/mark-as-delivered`.
 * That one is asserted by the SELLER. It is therefore exactly the signal a
 * referral must not trust — a fraudster who also controls a seller account
 * could self-refer, order from themselves and mark their own parcel delivered,
 * which is the throwaway-account farm the rule exists to prevent, just with one
 * extra click.
 *
 * `ubid_shipment.state` can only reach DELIVERED through `processEvent` in the
 * shipping lane, from a carrier event whose signature was verified
 * (`ubid_se_verified_before_processed_ck` refuses to process an unverified one),
 * whose status string was recognised rather than guessed (`UnknownCarrierStatus`
 * is refused, never assumed to be DELIVERED) and whose transition was monotonic
 * (a late event cannot un-deliver, and an unknown one cannot deliver). It is the
 * only delivery record in this system that a participant cannot write.
 *
 * All-or-nothing across parcels: a multi-parcel order counts as delivered only
 * when every non-cancelled shipment is DELIVERED. One arrived box out of three
 * is not a delivered order, and RETURNED or LOST leaves the order outstanding
 * forever rather than qualifying.
 */
export const deliveryForOrder = async (
  knex: SqlRunner,
  order_id: string
): Promise<DeliverySignal> => {
  const none = (reason: string): DeliverySignal => ({
    delivered: false,
    delivered_at: null,
    shipment_id: null,
    shipments: 0,
    reason,
  })

  try {
    const { rows } = await knex.raw(
      `SELECT
         count(*) FILTER (WHERE state <> 'CANCELLED')::int                     AS live,
         count(*) FILTER (WHERE state = 'DELIVERED')::int                      AS delivered,
         count(*) FILTER (WHERE state NOT IN ('DELIVERED','CANCELLED'))::int   AS outstanding,
         max(delivered_at) FILTER (WHERE state = 'DELIVERED')                  AS delivered_at,
         (array_agg(id ORDER BY delivered_at DESC NULLS LAST)
            FILTER (WHERE state = 'DELIVERED'))[1]                             AS shipment_id
       FROM ubid_shipment
      WHERE order_id = :o`,
      { o: order_id }
    )
    const row = rows[0]
    if (!row) return none("no shipment record for this order")

    const live = Number(row.live ?? 0)
    const delivered = Number(row.delivered ?? 0)
    const outstanding = Number(row.outstanding ?? 0)

    if (live === 0) {
      return none("this order has no live shipment; nothing was ever sent")
    }
    if (delivered === 0) {
      return none("no parcel on this order has been confirmed delivered by a carrier")
    }
    if (outstanding > 0) {
      return none(
        `${outstanding} of ${live} parcels on this order are still outstanding; a part-delivered order is not a delivered order`
      )
    }

    const at = asDate(row.delivered_at)
    if (!at) {
      // The schema forbids this (ubid_shp_delivered_ts_ck), so reaching it
      // means the row is not what it claims. Fail closed rather than stamping
      // now() over a missing carrier timestamp.
      return none("a shipment reads DELIVERED with no delivery timestamp")
    }

    return {
      delivered: true,
      delivered_at: at,
      shipment_id: row.shipment_id ? String(row.shipment_id) : null,
      shipments: live,
      reason: `all ${live} parcels confirmed delivered by the carrier`,
    }
  } catch (e) {
    return none(
      `the delivery record could not be read: ${e instanceof Error ? e.message : String(e)}`
    )
  }
}

/**
 * 🔑 PAYMENT IS uBid's OWN LEDGER, NOT THE PROVIDER AND NOT THE ORDER STATUS.
 *
 * `ubid_ledger_entry` is the money core's record of buyer money that actually
 * cleared: `recordCapture` writes SELLER_GROSS / SHIPPING / UBID_COMMISSION per
 * order, keyed to a real provider capture id, and only after `allocate` has
 * reconciled the captured amount to the marketplace economics to the centavo. A
 * row for an order therefore means the money arrived and balanced — a stronger
 * claim than `order.status = 'completed'` (which a workflow sets) or an
 * authorised-but-uncaptured payment (which is a promise, not money).
 *
 * This module only ever SELECTs from that table. The seller money core is
 * frozen and nothing here writes to it; referral credit is store credit and
 * lives in the engagement ledger.
 *
 * Any refund or chargeback at all disqualifies. A partly refunded order is a
 * dispute, and "we paid a referral on an order that came back" is not a
 * position worth defending for one credit.
 */
export const paymentForOrder = async (
  knex: SqlRunner,
  order_id: string
): Promise<PaymentSignal> => {
  const unpaid = (reason: string): PaymentSignal => ({
    paid: false,
    captured_minor: 0,
    returned_minor: 0,
    currency_code: null,
    reason,
  })

  try {
    const { rows } = await knex.raw(
      `SELECT
         COALESCE(SUM(amount_minor)
           FILTER (WHERE kind IN ('SELLER_GROSS','SHIPPING') AND capture_id IS NOT NULL), 0)::bigint AS captured,
         COALESCE(SUM(-amount_minor)
           FILTER (WHERE kind IN ('REFUND','CHARGEBACK')), 0)::bigint                                AS returned,
         min(currency_code) FILTER (WHERE kind IN ('SELLER_GROSS','SHIPPING'))                       AS currency
       FROM ubid_ledger_entry
      WHERE order_id = :o`,
      { o: order_id }
    )
    const row = rows[0]
    const captured = Number(row?.captured ?? 0)
    const returned = Number(row?.returned ?? 0)
    const currency_code = row?.currency ? String(row.currency) : null

    if (!Number.isSafeInteger(captured) || !Number.isSafeInteger(returned)) {
      return unpaid("the ledger totals for this order did not read as integers")
    }
    if (captured <= 0) {
      return unpaid(
        "uBid's ledger holds no captured payment for this order; an authorised or pending payment is a promise, not money"
      )
    }
    if (returned > 0) {
      return {
        paid: false,
        captured_minor: captured,
        returned_minor: returned,
        currency_code,
        reason: `${returned} centavos of this order were refunded or charged back`,
      }
    }

    return {
      paid: true,
      captured_minor: captured,
      returned_minor: 0,
      currency_code,
      reason: `${captured} centavos captured and unrefunded`,
    }
  } catch (e) {
    return unpaid(
      `the payment record could not be read: ${e instanceof Error ? e.message : String(e)}`
    )
  }
}

export interface OrderFacts {
  id: string
  customer_id: string | null
  created_at: Date | null
  canceled: boolean
}

/** The order, as the order table has it. Null when there is no such order. */
export const orderFacts = async (
  knex: SqlRunner,
  order_id: string
): Promise<OrderFacts | null> => {
  const { rows } = await knex.raw(
    `SELECT id, customer_id, created_at, canceled_at, deleted_at
       FROM "order" WHERE id = :o`,
    { o: order_id }
  )
  const row = rows[0]
  if (!row || row.deleted_at) return null
  return {
    id: String(row.id),
    customer_id: row.customer_id ? String(row.customer_id) : null,
    created_at: asDate(row.created_at),
    canceled: Boolean(row.canceled_at),
  }
}

/**
 * Is this the customer's FIRST order?
 *
 * The plan says the friend's FIRST order, and the word is load-bearing: paying
 * on "an" order would let a farm run one throwaway account through many cheap
 * delivered orders, or wait for whichever order happens to be easiest to get
 * delivered. Cancelled orders are not counted as earlier ones — an order that
 * was never going to exist should not disqualify the one the buyer actually
 * completed.
 */
export const isFirstOrder = async (
  knex: SqlRunner,
  customer_id: string,
  order: OrderFacts
): Promise<{ first: boolean; earlier: number }> => {
  if (!order.created_at) {
    // `order.created_at` is NOT NULL in Medusa's schema, so an unreadable one
    // means the row is not what it claims. Without it the "(created_at, id) <"
    // comparison below is NULL for every row and every order looks like a
    // first order — a fail-OPEN that would pay on any order at all.
    return { first: false, earlier: -1 }
  }
  const { rows } = await knex.raw(
    `SELECT count(*)::int AS earlier
       FROM "order" o
      WHERE o.customer_id = :c
        AND o.deleted_at IS NULL
        AND o.canceled_at IS NULL
        AND o.is_draft_order = false
        AND (o.created_at, o.id) < (:created::timestamptz, :id)`,
    { c: customer_id, created: order.created_at, id: order.id }
  )
  const earlier = Number(rows[0]?.earlier ?? 0)
  return { first: earlier === 0, earlier }
}

/**
 * Has this account bought before?
 *
 * Asked at LINK time, not at payout. "A referred account is an existing
 * customer" is the re-referral case the plan refuses: an account with order
 * history is not somebody's new friend, and letting one claim an invite turns
 * the referral budget into a rebate on orders that were already coming.
 */
export const hasOrderHistory = async (
  knex: SqlRunner,
  customer_id: string
): Promise<boolean> => {
  const { rows } = await knex.raw(
    `SELECT EXISTS (
       SELECT 1 FROM "order" o
        WHERE o.customer_id = :c
          AND o.deleted_at IS NULL
          AND o.is_draft_order = false
     ) AS existing`,
    { c: customer_id }
  )
  return rows[0]?.existing === true
}
