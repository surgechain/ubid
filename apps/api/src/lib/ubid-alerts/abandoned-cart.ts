/**
 * Phase 10 · "you left something in your cart."
 *
 * The same shape as the Phase 3 alerts, deliberately: decide, then claim, then
 * let a caller deliver. Nothing here imports the notification module, renders a
 * message or touches a credential — `dispatch.ts` does that, and only that.
 *
 * ⛔ THE RULE THIS FILE EXISTS FOR: A REMINDER IS BOUNDED AT BOTH ENDS.
 *
 * "A cart with items, not completed, untouched for a while" is not a reminder
 * query, it is a mailing list. On 2026-12-25 this database held 158 open carts,
 * 154 of them last touched more than thirty days ago, 119 of those carrying
 * line items from the 2026-09-02 fixture load. The lower bound (`idle_hours`)
 * decides how soon uBid may speak; the UPPER bound (`max_age_hours`) decides
 * whether there is still anything worth speaking about. A cart from September
 * is not an abandoned cart, it is a dead one, and a buyer reminded about it
 * learns only that uBid has been sitting on their data.
 *
 * ⛔ AND: no discount, ever. C-12's `substantiateDiscount` is the only thing in
 * this build allowed to produce a "was" or a percentage, and there is no price
 * movement on this path for it to substantiate. A reminder that offered 10% off
 * to come back would be a claim nothing produced, so this module carries no
 * price, no total and no code — only the count of what is in the cart. The
 * migration's `ubid_crn_no_discount_ck` is the same refusal in DDL.
 */

import { configInt, flagFor } from "../ubid-engagement/flags"
import { isOptedOut } from "./repo"
import type { SqlRunner } from "./types"

export const ABANDONED_CART_FLAG = "abandoned_cart_reminders"

/** How long a cart must sit untouched before uBid may say anything. */
export const DEFAULT_IDLE_HOURS = 24

/**
 * How old a cart may be and still be worth a reminder. 7 days.
 *
 * 🔑 Chosen as the outer edge of a decision a buyer might still be making. A
 * week covers the "I will think about it over the weekend" cart and excludes
 * everything that is really just a browsing session the buyer has forgotten.
 * It is also what keeps the first pass after enablement from being a bulk mail:
 * of the 158 open carts in this database, four fall inside it and 154 do not.
 */
export const DEFAULT_MAX_AGE_HOURS = 168

/** How many carts one pass will look at, absent a flag config. */
export const DEFAULT_MAX_PER_RUN = 200

/**
 * `ubid-cart-reminder:<cart>:<last activity, ISO with ms>`.
 *
 * Keyed to the ABANDONMENT, not to the pass. A dispatcher running every five
 * minutes builds the same key every time and claims once.
 *
 * ⛔ `toISOString()` and not a truncated form: a dropped millisecond would make
 * two readings of one abandonment look like two abandonments.
 */
export const cartReminderDedupeKey = (
  cart_id: string,
  last_activity_at: Date
): string => `ubid-cart-reminder:${cart_id}:${last_activity_at.toISOString()}`

/** A real, open, non-empty cart belonging to a real customer. */
export interface AbandonedCart {
  cart_id: string
  customer_id: string
  /** The account address, falling back to the cart's own. Null is unaddressable. */
  email: string | null
  item_count: number
  /** The latest of the cart's own touch and its lines' — uBid's idea of "left". */
  last_activity_at: Date
}

export interface CartReminderAlert {
  alert_type: "ABANDONED_CART"
  cart_id: string
  customer_id: string
  to: string
  item_count: number
  last_activity_at: Date
  /** What the dedupe is keyed on. One abandonment, one key, one message. */
  dedupe_key: string
}

export type CartReminderSkipReason =
  | "opted_out"
  | "unaddressable"
  | "already_reminded"

export interface SkippedCartReminder {
  cart_id: string
  reason: CartReminderSkipReason
}

export interface CartReminderRunResult {
  /** Claimed, unsent, and owed to a buyer. */
  claimed: CartReminderAlert[]
  /** Every candidate cart that produced nothing, and why. */
  skipped: SkippedCartReminder[]
  /** uBid's clock, so a caller reasons from the same instant the pass did. */
  server_now: Date
}

export interface AbandonedCartWindow {
  /** Nothing newer than this: the cart has not been left long enough. */
  idle_before: Date
  /** Nothing older than this: the cart is dead, not abandoned. */
  oldest: Date
  limit: number
}

/**
 * The real carts, read from `cart` and `cart_line_item`.
 *
 * Every clause here is a refusal, and they are all in SQL rather than in a
 * filter the caller could forget:
 *
 *   · `completed_at IS NULL`  — a cart that became an order is not abandoned.
 *   · `deleted_at IS NULL`    — on the cart AND on each line.
 *   · `JOIN customer`         — no guest carts. See the migration's note 3.
 *   · the two bounds          — the point of this module.
 *   · `NOT EXISTS`            — a cart already reminded is excluded here as
 *                               well as refused by the unique index, so a
 *                               finished reminder does not make a dead cart
 *                               look like a live candidate on every pass.
 *
 * ⛔ `last_activity_at` is `GREATEST(cart.updated_at, max(line.updated_at))`.
 * Adding an item to a week-old cart is activity; taking only the cart's own
 * column would call that cart abandoned on the strength of a stale timestamp.
 * The bounds are applied to that same expression in `HAVING`, not to
 * `cart.updated_at` in `WHERE`, so the figure the dedupe key is built from and
 * the figure the window was tested against are the same number.
 */
export const dueAbandonedCarts = async (
  knex: SqlRunner,
  window: AbandonedCartWindow
): Promise<AbandonedCart[]> => {
  const { rows } = await knex.raw(
    `SELECT c.id                                   AS cart_id,
            c.customer_id                          AS customer_id,
            COALESCE(cu.email, c.email)            AS email,
            count(li.id)                           AS item_count,
            GREATEST(c.updated_at, max(li.updated_at)) AS last_activity_at
       FROM cart c
       JOIN customer cu
         ON cu.id = c.customer_id AND cu.deleted_at IS NULL
       JOIN cart_line_item li
         ON li.cart_id = c.id AND li.deleted_at IS NULL
      WHERE c.deleted_at   IS NULL
        AND c.completed_at IS NULL
        AND NOT EXISTS (
              SELECT 1 FROM ubid_cart_reminder_notification n
               WHERE n.cart_id = c.id)
      GROUP BY c.id, c.customer_id, cu.email, c.email, c.updated_at
     HAVING count(li.id) > 0
        AND GREATEST(c.updated_at, max(li.updated_at)) <= :idle_before
        AND GREATEST(c.updated_at, max(li.updated_at)) >= :oldest
      -- Freshest abandonment first: if the limit truncates, the carts a buyer
      -- might still act on are the ones that get served.
      ORDER BY GREATEST(c.updated_at, max(li.updated_at)) DESC, c.id ASC
      LIMIT :limit`,
    {
      idle_before: window.idle_before,
      oldest: window.oldest,
      limit: window.limit,
    }
  )

  return rows.map((row) => {
    const count = Number(row.item_count)
    return {
      cart_id: String(row.cart_id),
      customer_id: String(row.customer_id),
      email:
        typeof row.email === "string" && row.email.length ? row.email : null,
      item_count: Number.isSafeInteger(count) ? count : 0,
      last_activity_at:
        row.last_activity_at instanceof Date
          ? row.last_activity_at
          : new Date(String(row.last_activity_at)),
    }
  })
}

/**
 * Claim the right to send one reminder, or lose the race.
 *
 * 🔑 THIS IS THE DEDUPE, and it is the whole of it: `ON CONFLICT DO NOTHING`
 * against a database unique, never an application check. `true` means this
 * caller wrote the row and may send; `false` means the abandonment has already
 * been spoken for — by an earlier pass, or by another worker a microsecond ago
 * — and this caller must stay quiet.
 *
 * `ON CONFLICT` is declared on `dedupe_key` only. The `cart_id` unique is
 * deliberately NOT swallowed here: a collision there means this cart has
 * already been reminded about under a DIFFERENT last-activity reading, and
 * "one reminder per cart, ever" is a refusal rather than a duplicate. The
 * caller turns it into `already_reminded`; it must not take the pass down with
 * it, because the other buyers' carts are still candidates.
 *
 * Claimed BEFORE delivery on purpose, as in `repo.ts`: Medusa's notification
 * module writes its own row in a committed transaction before attempting the
 * provider and flips it to `failure` in a `finally`, so a delivery failure is
 * recorded there rather than retried here into a second message.
 */
export const claimCartReminder = async (
  knex: SqlRunner,
  alert: CartReminderAlert
): Promise<boolean> => {
  const { rows } = await knex.raw(
    `INSERT INTO ubid_cart_reminder_notification
       (dedupe_key, cart_id, customer_id, item_count, last_activity_at)
     VALUES (:key, :cart, :c, :items, :at)
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING id`,
    {
      key: alert.dedupe_key,
      cart: alert.cart_id,
      c: alert.customer_id,
      items: alert.item_count,
      at: alert.last_activity_at,
    }
  )
  return rows.length > 0
}

/** A `cart_id` unique violation — this cart has been reminded about already. */
const isSecondReminderForCart = (e: unknown): boolean => {
  const err = e as { code?: string; constraint?: string; message?: string }
  if (err?.constraint === "ubid_crn_once_per_cart") return true
  return err?.code === "23505" && /ubid_crn_once_per_cart/.test(err?.message ?? "")
}

/** Every reminder already claimed for one cart. Diagnostic, and the tests. */
export const claimsForCart = async (
  knex: SqlRunner,
  cart_id: string
): Promise<Array<Record<string, unknown>>> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_cart_reminder_notification
      WHERE cart_id = :cart ORDER BY claimed_at ASC, id ASC`,
    { cart: cart_id }
  )
  return rows
}

/**
 * One pass over the abandoned carts.
 *
 * The gates, cheapest-and-most-refusing first, in the same order
 * `ubid-alerts/run.ts` and `ubid-calendar/notify.ts` use:
 *
 *   1. FLAG. Off means NO QUERIES AT ALL — a reminder class nobody switched on
 *      must be indistinguishable from a quiet one, not merely unsent.
 *   2. THE BOUNDS. Both of them, in the statement.
 *   3. OPT-OUT. Read BEFORE anything is claimed and long before a provider is
 *      reached, which is where ADR-011 §3 says a consent gate has to sit. Fails
 *      CLOSED: an unreadable preference is a withdrawal. It is the SAME
 *      `ubid_alert_preference` the Phase 3 alerts read, not a second one.
 *   4. ADDRESSABILITY. No address, no reminder, and said so rather than
 *      counted as nothing to do.
 *   5. THE DEDUPE. A unique insert. Losing it means staying quiet.
 */
export const claimDueCartReminders = async (
  knex: SqlRunner,
  now: Date = new Date()
): Promise<CartReminderRunResult> => {
  const result: CartReminderRunResult = { claimed: [], skipped: [], server_now: now }

  const flag = await flagFor(knex, ABANDONED_CART_FLAG)
  if (!flag.enabled) {
    // No queries, no rows read, nothing recorded as skipped — there is no
    // surface to be quiet about.
    return result
  }

  const idle_hours = configInt(flag, "idle_hours", DEFAULT_IDLE_HOURS)
  const max_age_hours = configInt(flag, "max_age_hours", DEFAULT_MAX_AGE_HOURS)
  const limit = configInt(flag, "max_per_run", DEFAULT_MAX_PER_RUN)

  // ⛔ A config that inverts the window selects nothing rather than selecting
  // everything. A fat-fingered `max_age_hours: 1` next to `idle_hours: 24` is
  // an empty pass, which is the safe reading of a nonsensical window.
  if (max_age_hours <= idle_hours) {
    return result
  }

  const carts = await dueAbandonedCarts(knex, {
    idle_before: new Date(now.getTime() - idle_hours * 3_600_000),
    oldest: new Date(now.getTime() - max_age_hours * 3_600_000),
    limit,
  })
  if (!carts.length) return result

  // One preference read per customer per pass, not one per cart: a buyer with
  // three abandoned carts is one person with one withdrawal.
  const optedOut = new Map<string, boolean>()

  for (const cart of carts) {
    if (!optedOut.has(cart.customer_id)) {
      optedOut.set(cart.customer_id, await isOptedOut(knex, cart.customer_id))
    }
    if (optedOut.get(cart.customer_id)) {
      // 🔑 Before anything is claimed, so a later opt-in cannot be ambushed by a
      // backlog of claims written while the buyer was withdrawn.
      result.skipped.push({ cart_id: cart.cart_id, reason: "opted_out" })
      continue
    }

    if (!cart.email) {
      result.skipped.push({ cart_id: cart.cart_id, reason: "unaddressable" })
      continue
    }

    const alert: CartReminderAlert = {
      alert_type: "ABANDONED_CART",
      cart_id: cart.cart_id,
      customer_id: cart.customer_id,
      to: cart.email,
      item_count: cart.item_count,
      last_activity_at: cart.last_activity_at,
      dedupe_key: cartReminderDedupeKey(cart.cart_id, cart.last_activity_at),
    }

    let claimed = false
    try {
      claimed = await claimCartReminder(knex, alert)
    } catch (e) {
      if (!isSecondReminderForCart(e)) throw e
      claimed = false
    }
    if (!claimed) {
      // Already spoken for. This is the dedupe doing its job, not an error.
      result.skipped.push({ cart_id: cart.cart_id, reason: "already_reminded" })
      continue
    }
    result.claimed.push(alert)
  }

  return result
}
