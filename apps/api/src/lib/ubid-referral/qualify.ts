import { grant } from "../ubid-engagement/ledger"

import { ReferralRejected } from "./errors"
import { referralForReferred, rowToReferral } from "./invite"
import { referralFlag, rewardsFrom } from "./rewards"
import {
  deliveryForOrder,
  isFirstOrder,
  orderFacts,
  paymentForOrder,
} from "./signals"
import type {
  GrantRef,
  Qualification,
  QualificationState,
  Referral,
  ReferralRewards,
  Settlement,
  SqlRunner,
} from "./types"

/**
 * ⛔ THE PAYOUT GATE.
 *
 * Both sides are credited only when the referred buyer's FIRST order is PAID
 * AND DELIVERED. Everything in this file is the machinery of that one
 * sentence, and the state machine it implements is:
 *
 *   (no link)  --signup, pays nothing-->  LINKED
 *   LINKED     --order delivered, not yet paid-->      LINKED   (queue PENDING)
 *   LINKED     --order paid, not yet delivered-->      LINKED   (no queue row at all)
 *   LINKED     --paid AND delivered, first order-->    QUALIFIED
 *   QUALIFIED  --two grants land-->                    PAID     (queue SETTLED)
 *   LINKED     --order refunded / not the first-->     LINKED   (queue REFUSED)
 *   PAID       --anything-->                           PAID     (replay, pays nothing)
 *
 * Note the asymmetry on the two "not yet" rows, and that it is the point. An
 * order that is paid but undelivered produces NO queue row, because only a
 * carrier-confirmed delivery creates one (see the trigger in
 * 2026-12-25-ubid-referral.sql). So the undelivered case is not a check that
 * could be forgotten — there is nothing to forget, because there is nothing to
 * settle. The delivered-but-unpaid case does produce a row, and that row sits
 * PENDING until the capture arrives, which is the common Philippine
 * cash-on-delivery ordering of events.
 *
 * 🔑 The payout is EVENT-DRIVEN. `settleQualification` is reached from the
 * delivery itself (the trigger enqueues inside the shipping transaction) or
 * from a capture (`settleForOrder`). `settlePending` exists as a safety net for
 * the crash-between-the-two-grants case, not as the mechanism — nothing in
 * this lane scans shipments or orders looking for work.
 */

const QUALIFICATION_COLUMNS = `
  id, shipment_id, order_id, delivered_at, state, reason, attempts, settled_at`

const asDate = (value: unknown): Date | null =>
  value instanceof Date ? value : value ? new Date(String(value)) : null

const rowToQualification = (row: Record<string, unknown>): Qualification => ({
  id: String(row.id),
  shipment_id: String(row.shipment_id),
  order_id: String(row.order_id),
  delivered_at: asDate(row.delivered_at) ?? new Date(0),
  state: String(row.state) as QualificationState,
  reason: row.reason ? String(row.reason) : null,
  attempts: Number(row.attempts ?? 0),
  settled_at: asDate(row.settled_at),
})

/**
 * 🔑 THE IDEMPOTENCY KEY.
 *
 * `referral:<referral_id>:<side>` — and deliberately NOT the order or the
 * shipment. The referral id is unique per (referrer, referred) pair, so these
 * two keys are the only two referral grants that pair can ever produce: a
 * replayed carrier event, a second delivered parcel, a re-run drain, a
 * concurrent worker and a second qualifying order all derive the same two keys
 * and all collide on the ledger's UNIQUE constraint. Had the key carried the
 * order id, two orders would have produced two distinct keys and the collision
 * — which is the whole mechanism — would never have happened.
 *
 * The order is not lost by leaving it out: it is recorded on the referral row,
 * on the qualification row, and in the entry's own `reason`.
 */
export const creditKey = (referral_id: string, side: "referrer" | "referred"): string =>
  `referral:${referral_id}:${side}`

export const qualificationById = async (
  knex: SqlRunner,
  id: string
): Promise<Qualification | null> => {
  const { rows } = await knex.raw(
    `SELECT ${QUALIFICATION_COLUMNS} FROM ubid_referral_qualification WHERE id = :id`,
    { id }
  )
  return rows[0] ? rowToQualification(rows[0]) : null
}

export const qualificationsForOrder = async (
  knex: SqlRunner,
  order_id: string
): Promise<Qualification[]> => {
  const { rows } = await knex.raw(
    `SELECT ${QUALIFICATION_COLUMNS} FROM ubid_referral_qualification
      WHERE order_id = :o ORDER BY created_at ASC`,
    { o: order_id }
  )
  return rows.map(rowToQualification)
}

export const pendingQualifications = async (
  knex: SqlRunner,
  limit = 100
): Promise<Qualification[]> => {
  const { rows } = await knex.raw(
    `SELECT ${QUALIFICATION_COLUMNS} FROM ubid_referral_qualification
      WHERE state = 'PENDING'
      ORDER BY created_at ASC
      LIMIT :lim`,
    { lim: Math.max(1, Math.min(500, limit)) }
  )
  return rows.map(rowToQualification)
}

const markQualification = async (
  knex: SqlRunner,
  id: string,
  state: QualificationState,
  reason: string
): Promise<void> => {
  await knex.raw(
    `UPDATE ubid_referral_qualification
        SET state = :state,
            reason = :reason,
            attempts = attempts + 1,
            settled_at = CASE WHEN :state = 'SETTLED' THEN now() ELSE NULL END
      WHERE id = :id`,
    { id, state, reason }
  )
}

/** The two ledger entries a paid referral produced, recovered by their keys. */
const entriesForPaidReferral = async (
  knex: SqlRunner,
  referral: Referral
): Promise<{ referrer: GrantRef; referred: GrantRef }> => {
  const { rows } = await knex.raw(
    `SELECT idempotency_key, id, amount_minor
       FROM ubid_engagement_ledger_entry
      WHERE idempotency_key = ANY(:keys)`,
    { keys: [creditKey(referral.id, "referrer"), creditKey(referral.id, "referred")] }
  )
  const byKey = new Map(rows.map((r) => [String(r.idempotency_key), r]))
  const side = (which: "referrer" | "referred"): GrantRef => {
    const row = byKey.get(creditKey(referral.id, which))
    return {
      entry_id: row ? String(row.id) : "",
      amount_minor: row
        ? Number(row.amount_minor)
        : Number(
            which === "referrer"
              ? referral.reward_referrer_minor
              : referral.reward_referred_minor
          ),
      duplicate: true,
    }
  }
  return { referrer: side("referrer"), referred: side("referred") }
}

/**
 * Settle one recorded delivery.
 *
 * Every exit writes the queue row's verdict, so "why did this delivery not pay
 * a referral" is answerable from the row rather than from a log search.
 */
export const settleQualification = async (
  knex: SqlRunner,
  qualification: Qualification | string
): Promise<Settlement> => {
  const q =
    typeof qualification === "string"
      ? await qualificationById(knex, qualification)
      : qualification
  if (!q) {
    return { result: "IGNORED", reason: "no such qualification row", referral_id: null }
  }

  const outcome = await decide(knex, q)

  // SETTLED is written by the payout path itself, once both grants exist.
  if (outcome.result !== "PAID") {
    await markQualification(knex, q.id, outcome.result, outcome.reason)
  }
  return outcome
}

const decide = async (knex: SqlRunner, q: Qualification): Promise<Settlement> => {
  const order = await orderFacts(knex, q.order_id)
  if (!order) {
    return {
      result: "IGNORED",
      reason: `no order ${q.order_id}; a delivery cannot be attributed to a buyer`,
      referral_id: null,
    }
  }
  if (!order.customer_id) {
    return {
      result: "IGNORED",
      reason: "this order has no customer; a guest order refers nobody",
      referral_id: null,
    }
  }

  const referral = await referralForReferred(knex, order.customer_id)
  if (!referral) {
    // The common answer. Most deliveries owe nobody anything.
    return {
      result: "IGNORED",
      reason: "the buyer on this order was not referred",
      referral_id: null,
    }
  }

  // A paid referral is history. Checked before the flag and before the
  // signals, because switching the feature off does not unpay what was paid.
  if (referral.status === "PAID") {
    if (
      referral.qualifying_order_id &&
      referral.qualifying_order_id !== q.order_id
    ) {
      // A later delivery for the same buyer. Credit is per referral, not per
      // parcel, so this one owes nothing — and saying so terminally is what
      // keeps it from sitting in the queue being re-asked forever.
      return {
        result: "IGNORED",
        reason: `referral ${referral.id} was already paid on order ${referral.qualifying_order_id}`,
        referral_id: referral.id,
      }
    }
    const entries = await entriesForPaidReferral(knex, referral)
    return {
      result: "PAID",
      referral_id: referral.id,
      order_id: referral.qualifying_order_id ?? q.order_id,
      referrer: entries.referrer,
      referred: entries.referred,
      currency_code: referral.currency_code ?? "php",
      replayed: true,
    }
  }
  if (referral.status === "REFUSED") {
    return {
      result: "REFUSED",
      reason: referral.refused_reason ?? "this referral was disqualified",
      referral_id: referral.id,
    }
  }

  // The kill switch. PENDING rather than terminal: the delivery really happened
  // and the operator may be mid-decision. Nothing is paid while it is off.
  const flag = await referralFlag(knex)
  if (!flag.enabled) {
    return {
      result: "PENDING",
      reason: "referral invites are switched off; nothing is credited while they are",
      referral_id: referral.id,
    }
  }
  let rewards: ReferralRewards
  try {
    rewards = rewardsFrom(flag)
  } catch (e) {
    // A reward size we do not trust is not paid at all.
    return {
      result: "PENDING",
      reason: e instanceof ReferralRejected ? e.message : String(e),
      referral_id: referral.id,
    }
  }

  if (order.canceled) {
    return {
      result: "REFUSED",
      reason: "this order was cancelled",
      referral_id: referral.id,
    }
  }

  // An order placed before the invite was claimed is not the friend's first
  // order — it is the invite being pointed at history.
  if (order.created_at && order.created_at < referral.linked_at) {
    const reason = `order ${order.id} predates the referral link; an invite cannot claim an order placed before it`
    await refuseReferral(knex, referral.id, reason)
    return { result: "REFUSED", reason, referral_id: referral.id }
  }

  const { first, earlier } = await isFirstOrder(knex, order.customer_id, order)
  if (!first) {
    // The referral itself stays LINKED: the buyer's genuine first order may yet
    // be delivered and paid, and it will arrive here with its own queue row.
    return {
      result: "REFUSED",
      reason:
        earlier < 0
          ? `order ${order.id} carries no readable creation time, so it cannot be established as a first order`
          : `order ${order.id} is not this buyer's first order (${earlier} earlier); a referral pays on the first order only`,
      referral_id: referral.id,
    }
  }

  // 🔑 BOTH SIDES OF THE GATE. Read, in this order, so the cheaper and more
  // common refusal answers first.
  const delivery = await deliveryForOrder(knex, order.id)
  if (!delivery.delivered) {
    return { result: "PENDING", reason: delivery.reason, referral_id: referral.id }
  }

  const payment = await paymentForOrder(knex, order.id)
  if (!payment.paid) {
    if (payment.returned_minor > 0) {
      const reason = `${payment.reason}; a refunded order earns no referral`
      await refuseReferral(knex, referral.id, reason)
      return { result: "REFUSED", reason, referral_id: referral.id }
    }
    return { result: "PENDING", reason: payment.reason, referral_id: referral.id }
  }

  return pay(knex, {
    referral,
    qualification: q,
    rewards,
    shipment_id: delivery.shipment_id ?? q.shipment_id,
  })
}

const refuseReferral = async (
  knex: SqlRunner,
  referral_id: string,
  reason: string
): Promise<void> => {
  await knex.raw(
    `UPDATE ubid_referral
        SET status = 'REFUSED', refused_reason = :reason
      WHERE id = :id AND status IN ('LINKED','QUALIFIED')`,
    { id: referral_id, reason }
  )
}

/**
 * Credit both sides.
 *
 * The order of writes is chosen so that a crash anywhere converges on the same
 * end state when the drain re-runs it: claim the referral, grant, grant, record
 * the payment, settle the queue row. Steps 2 and 3 are idempotent by the ledger
 * key, so a crash between them leaves one side credited and the re-run credits
 * the other. There is no transaction around it on purpose — the runtime hands
 * this lane a pooled connection, and a correctness story that depends on a
 * transaction nobody opened is worse than one carried by constraints.
 */
const pay = async (
  knex: SqlRunner,
  args: {
    referral: Referral
    qualification: Qualification
    rewards: ReferralRewards
    shipment_id: string
  }
): Promise<Settlement> => {
  const { referral, qualification, rewards, shipment_id } = args

  const { rows: claimed } = await knex.raw(
    `UPDATE ubid_referral
        SET status = 'QUALIFIED',
            qualifying_order_id = :order,
            qualifying_shipment_id = :shipment,
            qualified_at = COALESCE(qualified_at, :at::timestamptz)
      WHERE id = :id AND status = 'LINKED'
      RETURNING id, status, qualifying_order_id`,
    {
      id: referral.id,
      order: qualification.order_id,
      shipment: shipment_id,
      at: qualification.delivered_at,
    }
  )

  if (!claimed[0]) {
    // Somebody else moved it. Re-read rather than assuming which way.
    const { rows } = await knex.raw(
      `SELECT id, referrer_customer_id, referred_customer_id, code, status, linked_at,
              qualifying_order_id, qualifying_shipment_id, qualified_at,
              reward_referrer_minor, reward_referred_minor, currency_code, paid_at,
              refused_reason
         FROM ubid_referral WHERE id = :id`,
      { id: referral.id }
    )
    const current = rows[0] ? rowToReferral(rows[0]) : null
    if (!current) {
      return {
        result: "IGNORED",
        reason: "the referral vanished while it was being settled",
        referral_id: referral.id,
      }
    }
    if (current.status === "REFUSED") {
      return {
        result: "REFUSED",
        reason: current.refused_reason ?? "this referral was disqualified",
        referral_id: current.id,
      }
    }
    if (
      current.qualifying_order_id &&
      current.qualifying_order_id !== qualification.order_id
    ) {
      // Another order already claimed this referral. Credit is per referral,
      // not per delivery, so this delivery owes nothing.
      await markQualification(
        knex,
        qualification.id,
        "IGNORED",
        `referral ${current.id} was already qualified by order ${current.qualifying_order_id}`
      )
      return {
        result: "IGNORED",
        reason: `referral ${current.id} was already qualified by order ${current.qualifying_order_id}`,
        referral_id: current.id,
      }
    }
    // QUALIFIED or PAID on this same order: fall through and let the ledger
    // keys decide what, if anything, is still owed.
  }

  const referrerGrant = await grant(knex, {
    customer_id: referral.referrer_customer_id,
    amount_minor: rewards.referrer_minor,
    currency_code: rewards.currency_code,
    entry_type: "REFERRAL_REWARD",
    idempotency_key: creditKey(referral.id, "referrer"),
    reason: `referral — ${referral.referred_customer_id}'s first order ${qualification.order_id} was paid and delivered`,
    ref_type: "referral",
    ref_id: referral.id,
  })

  const referredGrant = await grant(knex, {
    customer_id: referral.referred_customer_id,
    amount_minor: rewards.referred_minor,
    currency_code: rewards.currency_code,
    entry_type: "REFERRAL_REWARD",
    idempotency_key: creditKey(referral.id, "referred"),
    reason: `referral welcome — first order ${qualification.order_id} paid and delivered`,
    ref_type: "referral",
    ref_id: referral.id,
  })

  await knex.raw(
    `UPDATE ubid_referral
        SET status = 'PAID',
            paid_at = COALESCE(paid_at, now()),
            reward_referrer_minor = COALESCE(reward_referrer_minor, :rr),
            reward_referred_minor = COALESCE(reward_referred_minor, :rd),
            currency_code = COALESCE(currency_code, :cur),
            qualifying_order_id = COALESCE(qualifying_order_id, :order),
            qualifying_shipment_id = COALESCE(qualifying_shipment_id, :shipment),
            qualified_at = COALESCE(qualified_at, :at::timestamptz)
      WHERE id = :id AND status <> 'PAID'`,
    {
      id: referral.id,
      rr: rewards.referrer_minor,
      rd: rewards.referred_minor,
      cur: rewards.currency_code,
      order: qualification.order_id,
      shipment: shipment_id,
      at: qualification.delivered_at,
    }
  )

  await markQualification(
    knex,
    qualification.id,
    "SETTLED",
    `both sides credited ${rewards.referrer_minor}/${rewards.referred_minor} ${rewards.currency_code}`
  )

  return {
    result: "PAID",
    referral_id: referral.id,
    order_id: qualification.order_id,
    referrer: {
      entry_id: referrerGrant.id,
      amount_minor: rewards.referrer_minor,
      duplicate: referrerGrant.duplicate,
    },
    referred: {
      entry_id: referredGrant.id,
      amount_minor: rewards.referred_minor,
      duplicate: referredGrant.duplicate,
    },
    currency_code: rewards.currency_code,
    replayed: referrerGrant.duplicate && referredGrant.duplicate,
  }
}

/**
 * The payment-side entry point.
 *
 * Called when a capture is recorded for an order. It settles only queue rows
 * that a DELIVERY already created — so an order that is paid and not delivered
 * finds nothing to settle and pays nothing, which is the structural half of the
 * rule rather than a check.
 */
export const settleForOrder = async (
  knex: SqlRunner,
  order_id: string
): Promise<Settlement[]> => {
  const rows = await qualificationsForOrder(knex, order_id)
  const open = rows.filter((r) => r.state === "PENDING" || r.state === "SETTLED")
  if (!open.length) {
    return [
      {
        result: "PENDING",
        reason: `no carrier-confirmed delivery has been recorded for order ${order_id}; payment alone credits nothing`,
        referral_id: null,
      },
    ]
  }
  const out: Settlement[] = []
  for (const q of open) {
    out.push(await settleQualification(knex, q))
  }
  return out
}

/** The delivery-side entry point, for a subscriber holding a shipment id. */
export const settleForShipment = async (
  knex: SqlRunner,
  shipment_id: string
): Promise<Settlement> => {
  const { rows } = await knex.raw(
    `SELECT ${QUALIFICATION_COLUMNS} FROM ubid_referral_qualification
      WHERE shipment_id = :s`,
    { s: shipment_id }
  )
  if (!rows[0]) {
    return {
      result: "IGNORED",
      reason: `shipment ${shipment_id} has no recorded delivery`,
      referral_id: null,
    }
  }
  return settleQualification(knex, rowToQualification(rows[0]))
}

/**
 * Drain what is still waiting. The safety net, not the mechanism.
 *
 * Most PENDING rows here are cash-on-delivery orders waiting for a capture that
 * has not been recorded yet, plus anything left mid-flight by a crash.
 */
export const settlePending = async (
  knex: SqlRunner,
  limit = 100
): Promise<{ paid: number; pending: number; ignored: number; refused: number }> => {
  const tally = { paid: 0, pending: 0, ignored: 0, refused: 0 }
  for (const q of await pendingQualifications(knex, limit)) {
    const out = await settleQualification(knex, q)
    if (out.result === "PAID") tally.paid++
    else if (out.result === "PENDING") tally.pending++
    else if (out.result === "IGNORED") tally.ignored++
    else tally.refused++
  }
  return tally
}
