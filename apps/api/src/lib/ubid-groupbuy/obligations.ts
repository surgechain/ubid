/**
 * 💰 Refund obligations: what uBid owes after an outcome, and the one honest
 * thing that can be said about it while payments are parked.
 *
 * ── The money reasoning, stated rather than assumed ───────────────────────
 *
 * A group buy takes payment before the outcome is known. There are only three
 * shapes for that, and the choice decides what a failure costs:
 *
 *   (a) AUTHORISE AT JOIN, CAPTURE AT CLOSE. Nothing is taken until the team
 *       reaches MET; a failure is a void, not a refund, and no money ever
 *       moved. This is the honest one. Its cost is that authorisations expire
 *       (commonly seven days, which caps the window) and that PH e-wallets and
 *       over-the-counter methods largely cannot do it — they capture or
 *       nothing.
 *   (b) CAPTURE AT JOIN, REFUND ON FAILURE. Required for the methods that
 *       cannot authorise. This is where the liability lives: between the join
 *       and the close uBid holds buyer money against an outcome that has not
 *       happened, and if the team fails that money must go back.
 *   (c) Collect nothing until MET, then ask everyone to pay. People vanish; the
 *       team "succeeds" and then does not.
 *
 * This build must support (b), so it needs a record of the liability. That
 * record is `ubid_groupbuy_refund_obligation`, and it is written in the same
 * statement as the close — the database refuses a FAILED team that has not
 * recorded an obligation for every member.
 *
 * ── Why no ledger entry is written here ───────────────────────────────────
 *
 * ⛔ `ubid-ledger` is FROZEN and is not touched by this module, not even to
 * read. It is the book of money that actually MOVED; nothing has moved, so
 * there is nothing for it to record. An obligation is a liability, not a
 * transaction, and writing a speculative REFUND row would put a refund in the
 * accounting book that no provider ever performed.
 *
 * When a provider exists, discharging an obligation will append a REFUND entry
 * through the frozen service as a COMPENSATING DEBIT — never a rewrite of the
 * original capture — keyed off `provider_refund_id`, which is what makes a
 * replayed webhook collide instead of refunding twice. That column is the
 * attachment point and it is null until then.
 *
 * ── What cannot be true yet ───────────────────────────────────────────────
 *
 * Every join has `collected_minor = 0`, because nothing can be captured. So
 * every obligation is a real entitlement with no cash behind it, and
 * `payable_minor` is zero on all of them. `dischargeObligation` therefore
 * REFUSES rather than silently succeeding: a refund recorded against money that
 * was never taken is the failure mode this whole file exists to prevent.
 */

import { RefundNotPayable } from "./errors"
import type {
  ObligationState,
  RefundObligation,
  SqlRunner,
} from "./types"

const asDate = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)))

const rowToObligation = (r: Record<string, unknown>): RefundObligation => ({
  id: String(r.id),
  team_id: String(r.team_id),
  join_id: String(r.join_id),
  customer_id: String(r.customer_id),
  currency_code: String(r.currency_code),
  reason: String(r.reason) as RefundObligation["reason"],
  quoted_minor: Number(r.quoted_minor),
  settled_price_minor: Number(r.settled_price_minor),
  amount_minor: Number(r.amount_minor),
  collected_minor: Number(r.collected_minor),
  payable_minor: Number(r.payable_minor ?? 0),
  state: String(r.state) as ObligationState,
  provider_refund_id: r.provider_refund_id ? String(r.provider_refund_id) : null,
  discharged_at: r.discharged_at ? asDate(r.discharged_at) : null,
  created_at: asDate(r.created_at),
})

/** Everything owed on one team. Reads the view, so `payable_minor` is included. */
export const obligationsForTeam = async (
  knex: SqlRunner,
  team_id: string
): Promise<RefundObligation[]> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_groupbuy_refund_due WHERE team_id = :t ORDER BY created_at ASC, id ASC`,
    { t: team_id }
  )
  return rows.map(rowToObligation)
}

/** What one buyer is owed, across every team they joined. */
export const obligationsForCustomer = async (
  knex: SqlRunner,
  customer_id: string
): Promise<RefundObligation[]> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_groupbuy_refund_due
      WHERE customer_id = :c ORDER BY created_at DESC, id ASC`,
    { c: customer_id }
  )
  return rows.map(rowToObligation)
}

/** The work queue: obligations still OWED, oldest first. */
export const openObligations = async (
  knex: SqlRunner,
  limit = 100
): Promise<RefundObligation[]> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_groupbuy_refund_due
      WHERE state = 'OWED' ORDER BY created_at ASC, id ASC LIMIT :limit`,
    { limit }
  )
  return rows.map(rowToObligation)
}

export interface RefundExposure {
  currency_code: string
  obligations: number
  /** What buyers are owed in principle. */
  owed_minor: number
  /** What is actually held against those obligations. Zero today. */
  collected_minor: number
  /** What could be moved right now. Zero while payments are parked. */
  payable_minor: number
}

/**
 * 💰 The one report that states the gap honestly: entitlements recorded on one
 * side, cash available to satisfy them on the other.
 *
 * While payments are parked `payable_minor` is zero on every row, so this
 * reads "N obligations, X owed, 0 payable" — which is the true position, and
 * the number to watch the day a provider is connected.
 */
export const refundExposure = async (
  knex: SqlRunner
): Promise<RefundExposure[]> => {
  const { rows } = await knex.raw(
    `SELECT currency_code,
            count(*)::int                      AS obligations,
            COALESCE(sum(amount_minor),0)::bigint    AS owed_minor,
            COALESCE(sum(collected_minor),0)::bigint AS collected_minor,
            COALESCE(sum(payable_minor),0)::bigint   AS payable_minor
       FROM ubid_groupbuy_refund_due
      WHERE state = 'OWED'
      GROUP BY currency_code
      ORDER BY currency_code`
  )
  return rows.map((r) => ({
    currency_code: String(r.currency_code),
    obligations: Number(r.obligations),
    owed_minor: Number(r.owed_minor),
    collected_minor: Number(r.collected_minor),
    payable_minor: Number(r.payable_minor),
  }))
}

/**
 * 💰 Record that a real refund happened.
 *
 * ⛔ This does NOT perform a refund and does not pretend to. It records one a
 * payment provider already performed, which is why a provider refund id is
 * mandatory: without it there is no evidence the money moved and nothing for a
 * future ledger entry to be keyed on.
 *
 * It refuses outright when nothing was collected for that join. That is the
 * state of every obligation today, so this path is currently unreachable in
 * practice — by design. Making it succeed would be the fake capture.
 */
export const dischargeObligation = async (
  knex: SqlRunner,
  input: { obligation_id: string; provider_refund_id: string; note?: string }
): Promise<RefundObligation> => {
  if (!input.provider_refund_id) {
    throw new RefundNotPayable(
      input.obligation_id,
      "a discharge must carry the provider's refund id as evidence that money moved"
    )
  }

  const { rows: found } = await knex.raw(
    `SELECT * FROM ubid_groupbuy_refund_due WHERE id = :id`,
    { id: input.obligation_id }
  )
  if (!found[0]) {
    throw new RefundNotPayable(input.obligation_id, "no such obligation")
  }
  const current = rowToObligation(found[0])

  if (current.state !== "OWED") {
    throw new RefundNotPayable(
      current.id,
      `it is already ${current.state}; an obligation is discharged once`
    )
  }
  if (current.collected_minor === 0) {
    throw new RefundNotPayable(
      current.id,
      "nothing was ever collected from this buyer, so there is nothing to give back. " +
        "Payments are parked: mark it NOT_COLLECTABLE instead of recording a refund that did not happen"
    )
  }

  const { rows } = await knex.raw(
    `UPDATE ubid_groupbuy_refund_obligation
        SET state = 'DISCHARGED', provider_refund_id = :ref,
            discharged_at = now(), note = :note
      WHERE id = :id AND state = 'OWED'
      RETURNING *`,
    { id: current.id, ref: input.provider_refund_id, note: input.note ?? null }
  )
  if (!rows[0]) {
    throw new RefundNotPayable(current.id, "it was discharged by someone else first")
  }
  return rowToObligation({ ...rows[0], payable_minor: current.payable_minor })
}

/**
 * 💰 Close out an obligation that no money ever backed.
 *
 * The entitlement stays on record — the row is never deleted and its amounts
 * are never rewritten — but it stops appearing as something to pay. Allowed
 * only when `collected_minor` is zero, enforced by a CHECK as well as here.
 *
 * This is the state almost every obligation in this build will end in, and
 * saying so plainly is better than leaving a permanent queue of refunds that
 * could never have been paid.
 */
export const markNotCollectable = async (
  knex: SqlRunner,
  obligation_id: string,
  note = "no payment provider was ever charged for this join"
): Promise<RefundObligation | null> => {
  const { rows } = await knex.raw(
    `UPDATE ubid_groupbuy_refund_obligation
        SET state = 'NOT_COLLECTABLE', note = :note
      WHERE id = :id AND state = 'OWED' AND collected_minor = 0
      RETURNING *`,
    { id: obligation_id, note }
  )
  if (!rows[0]) return null
  return rowToObligation({ ...rows[0], payable_minor: 0 })
}
