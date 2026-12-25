/**
 * Phase 4 · the rows behind "notify me when it starts".
 *
 * What a buyer asked for, and the one insert that decides whether uBid may say
 * anything. No judgement about the world lives here — whether a deal has
 * genuinely started is `notify.ts`, and what a deal even is is `calendar.ts`.
 *
 * ⛔ NOTHING IN THIS MODULE SENDS ANYTHING. There is no notification sink, no
 * provider, no message renderer and no import of one anywhere in this lane. It
 * records a request and claims the right to speak; a caller outside this file
 * scope hands claimed alerts to F-18's delivery path, exactly as
 * `ubid-alerts/send.ts` does for the Phase 3 alerts.
 */

import crypto from "crypto"

import type {
  CalendarEntry,
  DealStartAlert,
  DealStartRecipient,
  DealStartSubscription,
  SqlRunner,
} from "./types"

export class DealStartSubscriptionRejected extends Error {
  readonly status: number
  constructor(reason: string, status = 409) {
    super(`deal-start subscription refused — ${reason}`)
    this.name = "DealStartSubscriptionRejected"
    this.status = status
  }
}

/**
 * `pg` hands back a Date for timestamptz; stringifying it drops the
 * milliseconds. Repeated from `calendar.ts` for the reason stated there.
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
 * Ids are generated here rather than by the database so a caller can log the id
 * of a row it failed to insert. `gen_random_uuid()` would hide that.
 */
const newId = (): string => `dstart_${crypto.randomBytes(12).toString("hex")}`

const COLUMNS = `id, customer_id, price_list_id, created_at, cancelled_at`

const toSubscription = (row: Record<string, unknown>): DealStartSubscription => ({
  id: String(row.id),
  customer_id: String(row.customer_id),
  price_list_id: String(row.price_list_id),
  created_at: asDate(row.created_at) ?? new Date(0),
  cancelled_at: asDate(row.cancelled_at),
})

export const liveDealStartSubscription = async (
  knex: SqlRunner,
  customer_id: string,
  price_list_id: string
): Promise<DealStartSubscription | null> => {
  const { rows } = await knex.raw(
    `SELECT ${COLUMNS} FROM ubid_deal_start_subscription
      WHERE customer_id = :c AND price_list_id = :p AND cancelled_at IS NULL
      LIMIT 1`,
    { c: customer_id, p: price_list_id }
  )
  return rows[0] ? toSubscription(rows[0]) : null
}

/**
 * Record a "tell me when this starts" watch.
 *
 * ⛔ Only an UPCOMING deal may be watched, and the phase is the SERVER's — the
 * caller passes the entry `dealCalendarEntry` returned, never a phase of its
 * own. The three refusals are each a message that would otherwise be a lie:
 *
 *   · no entry      — there is no deal, or it has no start time to announce.
 *                     A watch on a deal with no `starts_at` is a promise with
 *                     no trigger, and it would sit live forever.
 *   · RUNNING       — it has already started. There is nothing to be told;
 *                     the honest answer is "it is on now", which the calendar
 *                     already says.
 *   · ENDED         — it is over. A watch here could only ever produce
 *                     "your deal has started" about a deal that has not and
 *                     never will.
 *
 * This mirrors `subscribeBackInStock`, which refuses an offer that is already
 * in stock for the same reason: a watch whose first evaluation would fire is
 * not a watch, it is a message dressed up as consent.
 */
export const subscribeDealStart = async (
  knex: SqlRunner,
  input: { customer_id: string; price_list_id: string },
  entry: CalendarEntry | null
): Promise<DealStartSubscription> => {
  if (!input.customer_id) {
    throw new DealStartSubscriptionRejected(
      "a signed-in buyer is required before uBid can promise to tell anyone anything",
      401
    )
  }
  if (!entry) {
    throw new DealStartSubscriptionRejected(
      "there is no scheduled deal here to be told about — a deal with no start time has no start to announce",
      404
    )
  }
  if (entry.phase === "RUNNING") {
    throw new DealStartSubscriptionRejected(
      "this deal has already started, so there is nothing still to be told"
    )
  }
  if (entry.phase === "ENDED") {
    throw new DealStartSubscriptionRejected(
      "this deal has already ended, and uBid will not promise to announce a start that cannot happen"
    )
  }

  const { rows } = await knex.raw(
    `INSERT INTO ubid_deal_start_subscription (id, customer_id, price_list_id)
     VALUES (:id, :c, :p)
     ON CONFLICT (customer_id, price_list_id) WHERE cancelled_at IS NULL
       DO NOTHING
     RETURNING ${COLUMNS}`,
    { id: newId(), c: input.customer_id, p: input.price_list_id }
  )
  if (rows[0]) return toSubscription(rows[0])

  // Already watching. Tapping "notify me" twice is one request, so the existing
  // row is the answer rather than an error.
  const existing = await liveDealStartSubscription(
    knex,
    input.customer_id,
    input.price_list_id
  )
  if (!existing) {
    throw new DealStartSubscriptionRejected(
      "the subscription could not be created or found"
    )
  }
  return existing
}

/** The buyer's own watches. Scoped in SQL, never by the caller. */
export const dealStartSubscriptionsForCustomer = async (
  knex: SqlRunner,
  customer_id: string
): Promise<DealStartSubscription[]> => {
  const { rows } = await knex.raw(
    `SELECT ${COLUMNS} FROM ubid_deal_start_subscription
      WHERE customer_id = :c AND cancelled_at IS NULL
      ORDER BY created_at DESC, id DESC`,
    { c: customer_id }
  )
  return rows.map(toSubscription)
}

/**
 * Stop watching. Scoped to the owner in the statement, so a guessed id cannot
 * cancel someone else's watch, and idempotent — cancelling twice is cancelled.
 */
export const cancelDealStart = async (
  knex: SqlRunner,
  customer_id: string,
  subscription_id: string
): Promise<boolean> => {
  const { rows } = await knex.raw(
    `UPDATE ubid_deal_start_subscription
        SET cancelled_at = now()
      WHERE id = :id AND customer_id = :c AND cancelled_at IS NULL
      RETURNING id`,
    { id: subscription_id, c: customer_id }
  )
  return rows.length > 0
}

/**
 * Live watches, with the address an announcement would need.
 *
 * A watch with no reachable email comes back with `email: null` rather than
 * being filtered out, so a pass can report "unaddressable" instead of silently
 * counting it as nothing to do.
 *
 * ⛔ A watch already claimed is excluded in SQL. The unique on
 * `subscription_id` would refuse it anyway, but reading it every pass would
 * make a finished promise look like a live one forever.
 */
export const dueDealStartSubscriptions = async (
  knex: SqlRunner,
  limit: number
): Promise<DealStartRecipient[]> => {
  const { rows } = await knex.raw(
    `SELECT s.id, s.customer_id, s.price_list_id, s.created_at, s.cancelled_at,
            c.email AS email
       FROM ubid_deal_start_subscription s
       LEFT JOIN customer c ON c.id = s.customer_id AND c.deleted_at IS NULL
      WHERE s.cancelled_at IS NULL
        AND NOT EXISTS (
              SELECT 1 FROM ubid_deal_start_notification n
               WHERE n.subscription_id = s.id)
      ORDER BY s.created_at ASC, s.id ASC
      LIMIT :limit`,
    { limit }
  )
  return rows.map((row) => ({
    ...toSubscription(row),
    email: typeof row.email === "string" && row.email.length ? row.email : null,
  }))
}

/**
 * Claim the right to announce one start, or lose the race.
 *
 * 🔑 THIS IS THE DEDUPE, and it is the whole of it: `ON CONFLICT DO NOTHING`
 * against two database uniques, never an application check. `true` means this
 * caller wrote the row and may speak; `false` means the start has already been
 * spoken for — by an earlier pass, or by another worker a microsecond ago — and
 * this caller must stay quiet. Medusa v2 schedules a job on EVERY worker, so
 * that race is the normal case rather than the exotic one.
 *
 * `ON CONFLICT` is declared on `dedupe_key`; the `subscription_id` unique is
 * deliberately NOT swallowed, because a collision there means the same buyer is
 * about to be told about a *different* start of the same deal — a rescheduled
 * window — and that is a refusal, not a duplicate to be shrugged off.
 *
 * Claimed BEFORE delivery on purpose, as in `ubid-alerts/repo.ts`: a delivery
 * failure is recorded by the notification module rather than retried here into
 * a second message.
 */
export const claimDealStart = async (
  knex: SqlRunner,
  alert: DealStartAlert
): Promise<boolean> => {
  const { rows } = await knex.raw(
    `INSERT INTO ubid_deal_start_notification
       (dedupe_key, subscription_id, customer_id, price_list_id, started_at, ends_at)
     VALUES (:key, :sub, :c, :p, :started, :ends)
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING id`,
    {
      key: alert.dedupe_key,
      sub: alert.subscription_id,
      c: alert.customer_id,
      p: alert.price_list_id,
      started: alert.started_at,
      ends: alert.ends_at,
    }
  )
  return rows.length > 0
}

/** Every start already claimed for one watch. Diagnostic, and the tests. */
export const claimsForDealStart = async (
  knex: SqlRunner,
  subscription_id: string
): Promise<Array<Record<string, unknown>>> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_deal_start_notification
      WHERE subscription_id = :s ORDER BY claimed_at ASC, id ASC`,
    { s: subscription_id }
  )
  return rows
}
