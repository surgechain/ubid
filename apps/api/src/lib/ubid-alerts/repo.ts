/**
 * Phase 3 alerts · the rows.
 *
 * Everything a buyer asked for, everything uBid decided to say, and the one
 * column that stops it saying anything. No decision lives here beyond the ones
 * the schema itself makes — what may be claimed is in `price-drop.ts`, what
 * counts as stock is in `back-in-stock.ts`.
 */

import type {
  AlertRecipient,
  AlertSubscription,
  AlertType,
  DecidedAlert,
  SqlRunner,
  StockState,
} from "./types"

export class AlertSubscriptionRejected extends Error {
  constructor(reason: string) {
    super(`alert subscription rejected — ${reason}`)
    this.name = "AlertSubscriptionRejected"
  }
}

const asDate = (value: unknown): Date | null => {
  if (value instanceof Date) return value
  if (typeof value === "string" || typeof value === "number") {
    const d = new Date(value)
    return Number.isNaN(d.getTime()) ? null : d
  }
  return null
}

const asIntOrNull = (value: unknown): number | null => {
  if (value === null || value === undefined) return null
  const n = Number(value)
  return Number.isSafeInteger(n) ? n : null
}

/**
 * Ids are generated here rather than by the database so the caller can log the
 * id of a row it failed to insert. `gen_random_uuid()` would hide that.
 */
const newId = (): string =>
  `alsub_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`

const SUBSCRIPTION_COLUMNS = `
  id, customer_id, alert_type, offer_id, variant_id, currency_code,
  subscribed_price_minor, stock_state, stock_state_at, created_at, cancelled_at`

const toSubscription = (row: Record<string, unknown>): AlertSubscription => ({
  id: String(row.id),
  customer_id: String(row.customer_id),
  alert_type: String(row.alert_type) as AlertType,
  offer_id: String(row.offer_id),
  variant_id: row.variant_id ? String(row.variant_id) : null,
  currency_code: String(row.currency_code),
  subscribed_price_minor: asIntOrNull(row.subscribed_price_minor),
  stock_state: row.stock_state ? (String(row.stock_state) as StockState) : null,
  stock_state_at: asDate(row.stock_state_at),
  created_at: asDate(row.created_at) ?? new Date(0),
  cancelled_at: asDate(row.cancelled_at),
})

export interface NewPriceDropSubscription {
  customer_id: string
  offer_id: string
  variant_id?: string | null
  currency_code: string
  /** The effective price the SERVER resolved. Never a number from a client. */
  subscribed_price_minor: number
}

export interface NewBackInStockSubscription {
  customer_id: string
  offer_id: string
  variant_id?: string | null
  currency_code: string
}

/**
 * Record a price-drop watch.
 *
 * 🔑 `subscribed_price_minor` is the anchor a future drop is measured against,
 * so it must be a price the server resolved at this instant. A client-supplied
 * number would let a buyer manufacture their own "drop" by claiming to have
 * subscribed at a price nobody was ever charged — and the alert would then be
 * true about nothing.
 */
export const subscribePriceDrop = async (
  knex: SqlRunner,
  input: NewPriceDropSubscription
): Promise<AlertSubscription> => {
  if (!Number.isSafeInteger(input.subscribed_price_minor) || input.subscribed_price_minor <= 0) {
    throw new AlertSubscriptionRejected(
      "no effective price could be resolved for this offer, so there is nothing a drop could be measured against"
    )
  }
  const { rows } = await knex.raw(
    `INSERT INTO ubid_alert_subscription
       (id, customer_id, alert_type, offer_id, variant_id, currency_code, subscribed_price_minor)
     VALUES (:id, :c, 'PRICE_DROP', :o, :v, :cur, :price)
     ON CONFLICT (customer_id, alert_type, offer_id, currency_code)
       WHERE cancelled_at IS NULL
       DO NOTHING
     RETURNING ${SUBSCRIPTION_COLUMNS}`,
    {
      id: newId(),
      c: input.customer_id,
      o: input.offer_id,
      v: input.variant_id ?? null,
      cur: input.currency_code.toLowerCase(),
      price: input.subscribed_price_minor,
    }
  )
  if (rows[0]) return toSubscription(rows[0])
  // Already watching. Asking twice is one request, so the existing row is the
  // answer rather than an error.
  const existing = await liveSubscription(
    knex, input.customer_id, "PRICE_DROP", input.offer_id, input.currency_code
  )
  if (!existing) {
    throw new AlertSubscriptionRejected("the subscription could not be created or found")
  }
  return existing
}

/**
 * Record a back-in-stock watch.
 *
 * ⛔ Only an offer whose stock is KNOWN and zero may be watched. Unknown stock
 * is not out of stock, and an offer that is in stock has nothing to come back
 * from — accepting either would mean the first evaluation fires an alert for a
 * restock that never happened.
 */
export const subscribeBackInStock = async (
  knex: SqlRunner,
  input: NewBackInStockSubscription,
  known_stock: number | null
): Promise<AlertSubscription> => {
  if (known_stock === null) {
    throw new AlertSubscriptionRejected(
      "stock for this offer cannot be established, and unknown stock is not out of stock"
    )
  }
  if (known_stock > 0) {
    throw new AlertSubscriptionRejected(
      `this offer has ${known_stock} available now, so there is nothing to be told about`
    )
  }
  const { rows } = await knex.raw(
    `INSERT INTO ubid_alert_subscription
       (id, customer_id, alert_type, offer_id, variant_id, currency_code,
        stock_state, stock_state_at)
     VALUES (:id, :c, 'BACK_IN_STOCK', :o, :v, :cur, 'OUT', now())
     ON CONFLICT (customer_id, alert_type, offer_id, currency_code)
       WHERE cancelled_at IS NULL
       DO NOTHING
     RETURNING ${SUBSCRIPTION_COLUMNS}`,
    {
      id: newId(),
      c: input.customer_id,
      o: input.offer_id,
      v: input.variant_id ?? null,
      cur: input.currency_code.toLowerCase(),
    }
  )
  if (rows[0]) return toSubscription(rows[0])
  const existing = await liveSubscription(
    knex, input.customer_id, "BACK_IN_STOCK", input.offer_id, input.currency_code
  )
  if (!existing) {
    throw new AlertSubscriptionRejected("the subscription could not be created or found")
  }
  return existing
}

export const liveSubscription = async (
  knex: SqlRunner,
  customer_id: string,
  alert_type: AlertType,
  offer_id: string,
  currency_code: string
): Promise<AlertSubscription | null> => {
  const { rows } = await knex.raw(
    `SELECT ${SUBSCRIPTION_COLUMNS} FROM ubid_alert_subscription
      WHERE customer_id = :c AND alert_type = :t AND offer_id = :o
        AND currency_code = :cur AND cancelled_at IS NULL
      LIMIT 1`,
    { c: customer_id, t: alert_type, o: offer_id, cur: currency_code.toLowerCase() }
  )
  return rows[0] ? toSubscription(rows[0]) : null
}

/** The buyer's own watches. Scoped in SQL, never by the caller. */
export const subscriptionsForCustomer = async (
  knex: SqlRunner,
  customer_id: string
): Promise<AlertSubscription[]> => {
  const { rows } = await knex.raw(
    `SELECT ${SUBSCRIPTION_COLUMNS} FROM ubid_alert_subscription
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
export const cancelSubscription = async (
  knex: SqlRunner,
  customer_id: string,
  subscription_id: string
): Promise<boolean> => {
  const { rows } = await knex.raw(
    `UPDATE ubid_alert_subscription
        SET cancelled_at = now()
      WHERE id = :id AND customer_id = :c AND cancelled_at IS NULL
      RETURNING id`,
    { id: subscription_id, c: customer_id }
  )
  return rows.length > 0
}

/**
 * 🔑 THE OPT-OUT CHECK. Fails CLOSED: a read that throws suppresses the alert.
 *
 * Absent row means never withdrawn. The grant side is the subscription itself —
 * see the migration's header, and ⛔ note that ADR-011 §F-43 records this build
 * has no consent artefact; this column is withdrawal for these alerts and is
 * not a consent system.
 */
export const isOptedOut = async (
  knex: SqlRunner,
  customer_id: string
): Promise<boolean> => {
  try {
    const { rows } = await knex.raw(
      `SELECT alerts_opted_out FROM ubid_alert_preference WHERE customer_id = :c`,
      { c: customer_id }
    )
    if (!rows[0]) return false
    return rows[0].alerts_opted_out === true
  } catch {
    // A preference table that cannot be read is a buyer whose withdrawal
    // cannot be honoured. Silence is the only safe answer.
    return true
  }
}

export interface AlertPreference {
  customer_id: string
  alerts_opted_out: boolean
  opted_out_at: Date | null
}

export const preferenceFor = async (
  knex: SqlRunner,
  customer_id: string
): Promise<AlertPreference> => {
  const { rows } = await knex.raw(
    `SELECT customer_id, alerts_opted_out, opted_out_at
       FROM ubid_alert_preference WHERE customer_id = :c`,
    { c: customer_id }
  )
  const row = rows[0]
  if (!row) return { customer_id, alerts_opted_out: false, opted_out_at: null }
  return {
    customer_id: String(row.customer_id),
    alerts_opted_out: row.alerts_opted_out === true,
    opted_out_at: asDate(row.opted_out_at),
  }
}

/**
 * Record a withdrawal, or its reversal.
 *
 * The timestamp is written by the database in the same statement as the flag,
 * so there is no window in which a buyer is withdrawn with no evidence of when.
 */
export const setOptOut = async (
  knex: SqlRunner,
  customer_id: string,
  opted_out: boolean
): Promise<AlertPreference> => {
  const { rows } = await knex.raw(
    `INSERT INTO ubid_alert_preference (customer_id, alerts_opted_out, opted_out_at, updated_at)
     VALUES (:c, :out::boolean, CASE WHEN :out::boolean THEN now() ELSE NULL END, now())
     ON CONFLICT (customer_id) DO UPDATE
       SET alerts_opted_out = EXCLUDED.alerts_opted_out,
           opted_out_at     = EXCLUDED.opted_out_at,
           updated_at       = now()
     RETURNING customer_id, alerts_opted_out, opted_out_at`,
    { c: customer_id, out: opted_out }
  )
  const row = rows[0]
  return {
    customer_id: String(row.customer_id),
    alerts_opted_out: row.alerts_opted_out === true,
    opted_out_at: asDate(row.opted_out_at),
  }
}

/**
 * Live subscriptions of one type, with the address and the title an alert would
 * need.
 *
 * A subscription with no reachable email comes back with `email: null` rather
 * than being filtered out, so the run can say "unaddressable" instead of
 * silently counting it as nothing to do.
 */
export const dueSubscriptions = async (
  knex: SqlRunner,
  alert_type: AlertType,
  limit: number
): Promise<AlertRecipient[]> => {
  const { rows } = await knex.raw(
    `SELECT s.id, s.customer_id, s.alert_type, s.offer_id, s.variant_id, s.currency_code,
            s.subscribed_price_minor, s.stock_state, s.stock_state_at, s.created_at,
            s.cancelled_at,
            c.email AS email,
            p.title AS title
       FROM ubid_alert_subscription s
       LEFT JOIN customer c ON c.id = s.customer_id AND c.deleted_at IS NULL
       LEFT JOIN offer o    ON o.id = s.offer_id AND o.deleted_at IS NULL
       LEFT JOIN product p  ON p.id = o.product_id AND p.deleted_at IS NULL
      WHERE s.alert_type = :t AND s.cancelled_at IS NULL
      ORDER BY s.created_at ASC, s.id ASC
      LIMIT :limit`,
    { t: alert_type, limit }
  )
  return rows.map((row) => ({
    ...toSubscription(row),
    email: typeof row.email === "string" && row.email.length ? row.email : null,
    // Carried through on the row so the message needs no second read.
    title: typeof row.title === "string" && row.title.length ? row.title : null,
  }))
}

/**
 * Write the last KNOWN stock state, and return the instant it last changed.
 *
 * 🔑 `stock_state_at` moves ONLY when the state actually changes, so it is the
 * identity of one restock. Two workers evaluating the same restock converge on
 * the same timestamp — the second one's `CASE` sees the state already set and
 * preserves it — and therefore on the same dedupe key, where the unique index
 * settles which of them speaks.
 *
 * ⛔ Never called with an unknown reading. Unknown leaves the column alone.
 */
export const recordKnownStockState = async (
  knex: SqlRunner,
  subscription_id: string,
  state: StockState
): Promise<{ state: StockState; state_at: Date } | null> => {
  const { rows } = await knex.raw(
    `UPDATE ubid_alert_subscription
        SET stock_state = :state,
            stock_state_at = CASE
              WHEN stock_state IS DISTINCT FROM :state THEN now()
              ELSE stock_state_at
            END
      WHERE id = :id AND cancelled_at IS NULL AND alert_type = 'BACK_IN_STOCK'
      RETURNING stock_state, stock_state_at`,
    { id: subscription_id, state }
  )
  const row = rows[0]
  const state_at = row ? asDate(row.stock_state_at) : null
  if (!row || !state_at) return null
  return { state: String(row.stock_state) as StockState, state_at }
}

/**
 * Claim the right to send one alert, or lose the race.
 *
 * 🔑 This IS the dedupe, and it is the whole of it: a UNIQUE constraint on
 * `dedupe_key`, never an application check. `true` means this caller wrote the
 * row and may send; `false` means the movement has already been spoken for —
 * by an earlier run, or by another worker a microsecond ago — and this caller
 * must stay quiet.
 *
 * Claimed BEFORE delivery on purpose. Medusa's notification module writes its
 * own row in a committed transaction before attempting the provider and flips
 * it to `failure` in a `finally`, so a delivery failure is recorded there
 * rather than being retried here into a second message.
 */
export const claimAlert = async (
  knex: SqlRunner,
  alert: DecidedAlert
): Promise<boolean> => {
  const common = {
    key: alert.dedupe_key,
    sub: alert.subscription_id,
    c: alert.customer_id,
    o: alert.offer_id,
    cur: alert.currency_code,
  }
  const { rows } =
    alert.alert_type === "PRICE_DROP"
      ? await knex.raw(
          `INSERT INTO ubid_alert_notification
             (dedupe_key, subscription_id, customer_id, alert_type, offer_id,
              currency_code, was_minor, now_minor, discount_pct)
           VALUES (:key, :sub, :c, 'PRICE_DROP', :o, :cur, :was, :now, :pct)
           ON CONFLICT (dedupe_key) DO NOTHING
           RETURNING id`,
          {
            ...common,
            was: alert.was_minor ?? null,
            now: alert.now_minor,
            pct: alert.discount_pct ?? null,
          }
        )
      : await knex.raw(
          `INSERT INTO ubid_alert_notification
             (dedupe_key, subscription_id, customer_id, alert_type, offer_id,
              currency_code, stock_available)
           VALUES (:key, :sub, :c, 'BACK_IN_STOCK', :o, :cur, :stock)
           ON CONFLICT (dedupe_key) DO NOTHING
           RETURNING id`,
          { ...common, stock: alert.stock_available }
        )
  return rows.length > 0
}

/** Every alert already claimed for one subscription. Diagnostic and tests. */
export const claimsForSubscription = async (
  knex: SqlRunner,
  subscription_id: string
): Promise<Array<Record<string, unknown>>> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_alert_notification
      WHERE subscription_id = :s ORDER BY claimed_at ASC, id ASC`,
    { s: subscription_id }
  )
  return rows
}
