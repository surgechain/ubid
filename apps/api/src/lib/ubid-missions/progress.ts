import { periodKeyFor, periodWindow } from "./period"
import { missionCatalog } from "./catalog"
import type {
  MissionDefinition,
  MissionProgress,
  SqlRunner,
} from "./types"

/**
 * Mission progress, counted by the SERVER from real rows.
 *
 * ⛔ THE RULE THIS FILE EXISTS TO ENFORCE: nothing here reads a counter, a
 * total, or anything a client sent. Every number below is a `count(*)` over
 * rows that exist for an independent reason — engagement events the engine
 * recorded, reviews attached to the customer's own orders, the customer and
 * address records themselves. A mission is complete when those rows say so and
 * at no other time.
 *
 * Two further choices are deliberate:
 *
 *   * BROWSING COUNTS DISTINCT PRODUCTS, not events. Reloading one product page
 *     five times is one item browsed. Counting raw events would make "browse 5
 *     items" payable by holding F5, which is not the behaviour the mission is
 *     buying.
 *   * A FAILED READ IS NOT ZERO AND NOT COMPLETE. It comes back
 *     `measurable: false`, which the claim path refuses. "We could not check"
 *     must never resolve to "they did it", and it must not resolve to a
 *     confident "they did not" on a surface either.
 */

type Counter = (
  knex: SqlRunner,
  args: { customer_id: string; from: Date; to: Date }
) => Promise<number>

/** Distinct refs of one event type inside the window, for this customer. */
const distinctEvents =
  (type: "PRODUCT_VIEW" | "ADD_TO_CART" | "WISHLIST_ADD"): Counter =>
  async (knex, { customer_id, from, to }) => {
    const { rows } = await knex.raw(
      `SELECT count(DISTINCT ref_id)::int AS c
         FROM ubid_engagement_event
        WHERE customer_id = :c
          AND type = :t
          AND ref_id IS NOT NULL
          AND occurred_at >= :from
          AND occurred_at < :to`,
      { c: customer_id, t: type, from, to }
    )
    return Number(rows[0]?.c ?? 0)
  }

/**
 * A review the customer wrote, on an order that is the customer's own.
 *
 * Both links are required. The review module links a review to its author and
 * to the order it is about; a review that satisfies only one of those is either
 * a seller review posted from somewhere else or a row whose ownership cannot be
 * established, and neither is "reviewed an order you received".
 */
const reviewedAnOrder: Counter = async (knex, { customer_id, from, to }) => {
  const { rows } = await knex.raw(
    `SELECT count(DISTINCT r.id)::int AS c
       FROM review r
       JOIN customer_customer_review_review crr
         ON crr.review_id = r.id AND crr.deleted_at IS NULL
        AND crr.customer_id = :c
       JOIN order_order_review_review orr
         ON orr.review_id = r.id AND orr.deleted_at IS NULL
       JOIN "order" o
         ON o.id = orr.order_id AND o.deleted_at IS NULL
        AND o.customer_id = :c
      WHERE r.deleted_at IS NULL
        AND r.created_at >= :from
        AND r.created_at < :to`,
    { c: customer_id, from, to }
  )
  return Number(rows[0]?.c ?? 0)
}

/**
 * A profile is complete when the fields a delivery actually needs are filled:
 * a name, a way to reach the buyer, and one usable address. Blank-but-present
 * is not filled — a whitespace phone number is the same as no phone number to
 * the courier who has to ring it.
 *
 * The window is ignored on purpose. A profile completed last year is complete
 * today, which is why this mission's period is 'ONCE': it pays for reaching the
 * state, so it must not pay again for still being in it.
 */
const profileComplete: Counter = async (knex, { customer_id }) => {
  const { rows } = await knex.raw(
    `SELECT count(*)::int AS c
       FROM customer c
      WHERE c.id = :c
        AND c.deleted_at IS NULL
        AND length(btrim(coalesce(c.first_name, ''))) > 0
        AND length(btrim(coalesce(c.last_name, ''))) > 0
        AND length(btrim(coalesce(c.email, ''))) > 0
        AND length(btrim(coalesce(c.phone, ''))) > 0
        AND EXISTS (
          SELECT 1 FROM customer_address a
           WHERE a.customer_id = c.id
             AND a.deleted_at IS NULL
             AND length(btrim(coalesce(a.address_1, ''))) > 0
             AND length(btrim(coalesce(a.city, ''))) > 0
             AND length(btrim(coalesce(a.country_code, ''))) > 0
        )`,
    { c: customer_id }
  )
  return Number(rows[0]?.c ?? 0)
}

/**
 * 🔑 The counters, by mission key.
 *
 * A catalogue row with no counter here is UNMEASURABLE and therefore unpayable.
 * That is the fail-closed direction: adding a mission to the table cannot start
 * paying for it until someone has written the query that proves it was done.
 */
const COUNTERS: Record<string, Counter> = {
  browse_5: distinctEvents("PRODUCT_VIEW"),
  cart_1: distinctEvents("ADD_TO_CART"),
  wishlist_1: distinctEvents("WISHLIST_ADD"),
  review_order: reviewedAnOrder,
  profile_complete: profileComplete,
}

export interface CountedProgress {
  progress_count: number
  complete: boolean
  measurable: boolean
  period_key: string
}

/** Count one mission's evidence. Never throws: an unreadable count is unmeasurable. */
export const countProgress = async (
  knex: SqlRunner,
  definition: MissionDefinition,
  args: { customer_id: string; at?: Date }
): Promise<CountedProgress> => {
  const at = args.at ?? new Date()
  const period_key = periodKeyFor(definition, at)
  const counter = COUNTERS[definition.key]
  if (!counter) {
    return { progress_count: 0, complete: false, measurable: false, period_key }
  }
  const { from, to } = periodWindow(definition, at)
  try {
    const counted = await counter(knex, { customer_id: args.customer_id, from, to })
    const progress_count = Number.isSafeInteger(counted) && counted > 0 ? counted : 0
    return {
      progress_count,
      complete: progress_count >= definition.target_count,
      measurable: true,
      period_key,
    }
  } catch {
    return { progress_count: 0, complete: false, measurable: false, period_key }
  }
}

/** Which periods this customer has already been paid for. */
export const claimedPeriods = async (
  knex: SqlRunner,
  customer_id: string
): Promise<Set<string>> => {
  try {
    const { rows } = await knex.raw(
      `SELECT mission_key, period_key FROM ubid_mission_claim WHERE customer_id = :c`,
      { c: customer_id }
    )
    return new Set(rows.map((r) => `${String(r.mission_key)}:${String(r.period_key)}`))
  } catch {
    // Fail closed: if the claim history cannot be read, every mission reads as
    // already claimed rather than as freshly claimable.
    return new Set(["*"])
  }
}

/**
 * Every enabled mission with this customer's real progress.
 *
 * `remaining_minor` is passed in rather than re-read so one request renders one
 * consistent picture of the day's cap.
 */
export const missionProgressFor = async (
  knex: SqlRunner,
  args: { customer_id: string; at?: Date; remaining_minor: number }
): Promise<MissionProgress[]> => {
  const at = args.at ?? new Date()
  const catalog = await missionCatalog(knex)
  const claimed = await claimedPeriods(knex, args.customer_id)
  const unreadable = claimed.has("*")

  const out: MissionProgress[] = []
  for (const definition of catalog) {
    const counted = await countProgress(knex, definition, {
      customer_id: args.customer_id,
      at,
    })
    const alreadyClaimed =
      unreadable || claimed.has(`${definition.key}:${counted.period_key}`)
    out.push({
      ...definition,
      period_key: counted.period_key,
      // Capped for display only: "7 of 5" reads like a bug. The claim path
      // uses the raw count from `countProgress`, never this one.
      progress_count: Math.min(counted.progress_count, definition.target_count),
      complete: counted.complete,
      measurable: counted.measurable,
      claimed: alreadyClaimed,
      claimable:
        counted.complete &&
        counted.measurable &&
        !alreadyClaimed &&
        definition.reward_minor <= args.remaining_minor,
    })
  }
  return out
}
