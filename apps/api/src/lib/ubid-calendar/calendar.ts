/**
 * Phase 4 · the flash-deal calendar.
 *
 * ⛔ THE DESIGN RULE THIS FILE EXISTS FOR: a calendar entry is two real
 * instants off a real `price_list`, and the server's own clock. There is no
 * stored duration, no "deal lasts N hours", no "resets daily", and nothing a
 * second read could turn into a different start or end time. A deal cannot be
 * made to begin again by anything in this module.
 *
 * ⛔ A deal missing EITHER instant has no calendar entry. Without a start there
 * is nothing to schedule and nothing to be notified about; without an end there
 * is nothing to count down. This excludes no flash deal — C-9's
 * `createFlashDeal` (../ubid-merchandising/flash-deals.ts) refuses to write one
 * without both — it excludes open-ended price lists, which are not deals.
 *
 * 🔑 THE PHASE IS THE SERVER'S. `phaseAt` is the only place "upcoming",
 * "running" and "ended" are decided, from the stored instants and nothing else,
 * and every surface states it explicitly. An expired deal therefore renders
 * "deal ended" rather than a negative timer, and a client clock cannot vote.
 *
 * 🔑 BUILT ON THE COMMITTED READERS, not beside them.
 * `dealWindowsEndingWithin` is the authority on which deals end within a
 * horizon, and `dealWindow` on one deal's instants — both in
 * `../ubid-engagement/scarcity.ts`, both already applying the `asDate` rule
 * below. This module narrows their output to what a public calendar may carry
 * and states the phase; it does not restate their window arithmetic.
 *
 * 🚫 THE CALENDAR QUOTES NO PRICE, on purpose. An upcoming deal is by
 * definition not yet the effective price — `effectivePriceFor` would, correctly,
 * return the BASE price for it — so a price shown next to a scheduled start
 * would be a claim the price reader will not honour until the deal opens. The
 * priced surface is `dealsEndingSoon` (api/store/ubid/deals/deals.ts), which
 * adjudicates every entry through that reader. The calendar says WHEN.
 */

import { dealWindow, dealWindowsEndingWithin } from "../ubid-engagement/scarcity"
import { configInt, flagFor } from "../ubid-engagement/flags"
import type { CalendarEntry, DealCalendar, DealPhase, SqlRunner } from "./types"

export const CALENDAR_FLAG = "deal_calendar"

/** A week ahead: far enough to plan around, near enough to still be true. */
export const DEFAULT_WINDOW_HOURS = 24 * 7
export const DEFAULT_LIMIT = 24
export const MAX_WINDOW_HOURS = 24 * 30
export const MAX_LIMIT = 48

/**
 * 🔑 `pg` hands back a `Date` for timestamptz. Stringifying it first DROPS the
 * milliseconds, which would put a start time up to 999ms out — and the start
 * time is both what a buyer is promised and the identity the start alert's
 * dedupe key is built from, so a dropped millisecond is a duplicate message.
 *
 * This mirrors the helper in `../ubid-engagement/scarcity.ts`; that module is
 * owned elsewhere and does not export it, so the pattern is repeated rather
 * than the rule bent.
 */
const asDate = (value: unknown): Date | null => {
  if (value instanceof Date) return value
  if (typeof value === "string" || typeof value === "number") {
    const d = new Date(value)
    return Number.isNaN(d.getTime()) ? null : d
  }
  return null
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max)

/**
 * Where a deal is in its own window.
 *
 * ENDED is tested FIRST so that a malformed window — one whose `ends_at` is at
 * or before its `starts_at` — reads as ended rather than as a deal that is
 * perpetually about to start. A window that never contains the present is not
 * a deal anybody can take part in.
 */
export const phaseAt = (starts_at: Date, ends_at: Date, now: Date): DealPhase => {
  if (ends_at.getTime() <= now.getTime()) return "ENDED"
  if (starts_at.getTime() > now.getTime()) return "UPCOMING"
  return "RUNNING"
}

const entryOf = (
  price_list_id: string,
  offer_ids: string[],
  starts_at: Date,
  ends_at: Date,
  now: Date
): CalendarEntry => {
  const phase = phaseAt(starts_at, ends_at, now)
  return {
    price_list_id,
    offer_ids,
    starts_at,
    ends_at,
    phase,
    // Never negative, and zero the moment the thing has happened. A negative
    // "starts in" is how a client ends up rendering a countdown backwards.
    starts_in_ms: Math.max(0, starts_at.getTime() - now.getTime()),
    ends_in_ms: Math.max(0, ends_at.getTime() - now.getTime()),
  }
}

export interface CalendarSettings {
  enabled: boolean
  window_hours: number
  limit: number
}

/** Flags fail closed, so an unreadable flag yields a calendar that shows nothing. */
export const calendarSettings = async (knex: SqlRunner): Promise<CalendarSettings> => {
  const flag = await flagFor(knex, CALENDAR_FLAG)
  return {
    enabled: flag.enabled,
    window_hours: clamp(
      configInt(flag, "window_hours", DEFAULT_WINDOW_HOURS),
      0,
      MAX_WINDOW_HOURS
    ),
    limit: clamp(configInt(flag, "limit", DEFAULT_LIMIT), 0, MAX_LIMIT),
  }
}

/**
 * The seller predicate from `../ubid-merchandising/visible-offers`, restated
 * against the injected instant rather than `now()` so a test can pin it.
 *
 * A closed, suspended or deleted seller's deal is not something a buyer can
 * act on, so it has no place on a calendar of what is coming.
 */
const VISIBLE_OFFER = `
  JOIN price p ON p.price_list_id = pl.id AND p.deleted_at IS NULL
  JOIN price_rule pr ON pr.price_id = p.id AND pr.attribute = 'offer_id'
                    AND pr.deleted_at IS NULL
  JOIN offer o  ON o.id = pr.value AND o.deleted_at IS NULL
  JOIN seller s ON s.id = o.seller_id AND s.deleted_at IS NULL
               AND s.status = 'open'
               AND (s.closed_from IS NULL OR s.closed_from > :now)
               AND (s.closed_to   IS NULL OR s.closed_to   < :now)`

/**
 * A public calendar entry needs both instants and must not be buyer-scoped.
 *
 * `price_list_rule` rows are what make a list apply to *some* customers;
 * `effectivePriceFor` refuses such a list outright, so announcing its start to
 * everyone would promise a deal most buyers would never be given.
 */
const PUBLIC_DEAL = `
      pl.deleted_at IS NULL
  AND pl.starts_at IS NOT NULL
  AND pl.ends_at   IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM price_list_rule plr
                   WHERE plr.price_list_id = pl.id AND plr.deleted_at IS NULL)`

export interface PublicDeal {
  price_list_id: string
  status: string
  offer_ids: string[]
  starts_at: Date
  ends_at: Date
}

/**
 * Of the given price lists, the ones a public calendar may carry — with their
 * status and the offers they actually price.
 *
 * Status is RETURNED rather than filtered on, because the right answer differs
 * by phase: a draft that has not started must not be announced, but an ENDED
 * deal is still a deal that ended and the price-list sweeper demotes expired
 * lists to `draft`. Filtering here would make every finished deal vanish — the
 * same reasoning as `dealCountdown`'s.
 */
export const publicDealsByIds = async (
  knex: SqlRunner,
  price_list_ids: string[],
  now: Date = new Date()
): Promise<Map<string, PublicDeal>> => {
  const out = new Map<string, PublicDeal>()
  const ids = [...new Set(price_list_ids.filter(Boolean))]
  if (!ids.length) return out
  try {
    const { rows } = await knex.raw(
      `SELECT pl.id AS price_list_id, pl.status, pl.starts_at, pl.ends_at,
              array_agg(DISTINCT pr.value) AS offer_ids
         FROM price_list pl
         ${VISIBLE_OFFER}
        WHERE pl.id = ANY(:ids)
          AND ${PUBLIC_DEAL}
        GROUP BY pl.id, pl.status, pl.starts_at, pl.ends_at`,
      { ids, now }
    )
    for (const row of rows) {
      const starts_at = asDate(row.starts_at)
      const ends_at = asDate(row.ends_at)
      if (!starts_at || !ends_at) continue
      out.set(String(row.price_list_id), {
        price_list_id: String(row.price_list_id),
        status: String(row.status),
        offer_ids: ((row.offer_ids as unknown[]) ?? []).map((v) => String(v)),
        starts_at,
        ends_at,
      })
    }
  } catch {
    // Fail closed. A calendar that cannot establish which deals are public
    // shows nothing rather than announcing a list it has not checked.
    return new Map()
  }
  return out
}

/**
 * Deals that have NOT started yet and will start inside the horizon.
 *
 * Soonest first, by the deal's own `starts_at`. `status = 'active'` is required
 * here and not merely preferred: C-9 publishes a deal as `active` the moment it
 * is written, future window and all, so a list still sitting in `draft` is one
 * the seller has not published and uBid has no business advertising.
 */
export const upcomingDeals = async (
  knex: SqlRunner,
  opts: { window_hours?: number; limit?: number; now?: Date } = {}
): Promise<CalendarEntry[]> => {
  const now = opts.now ?? new Date()
  const limit = clamp(opts.limit ?? DEFAULT_LIMIT, 0, MAX_LIMIT)
  const window_hours = clamp(opts.window_hours ?? DEFAULT_WINDOW_HOURS, 0, MAX_WINDOW_HOURS)
  if (limit === 0 || window_hours === 0) return []

  try {
    const { rows } = await knex.raw(
      `SELECT pl.id AS price_list_id, pl.starts_at, pl.ends_at,
              array_agg(DISTINCT pr.value) AS offer_ids
         FROM price_list pl
         ${VISIBLE_OFFER}
        WHERE pl.status = 'active'
          AND pl.starts_at >  :now
          AND pl.starts_at <= :until
          -- A window that closes before it opens is not a deal that is coming.
          AND pl.ends_at > pl.starts_at
          AND ${PUBLIC_DEAL}
        GROUP BY pl.id, pl.starts_at, pl.ends_at
        ORDER BY pl.starts_at ASC, pl.id ASC
        LIMIT :limit`,
      {
        now,
        until: new Date(now.getTime() + window_hours * 3600_000),
        limit,
      }
    )
    const entries: CalendarEntry[] = []
    for (const row of rows) {
      const starts_at = asDate(row.starts_at)
      const ends_at = asDate(row.ends_at)
      // Both instants or no entry. Not a default, not "now", not an estimate.
      if (!starts_at || !ends_at) continue
      entries.push(
        entryOf(
          String(row.price_list_id),
          ((row.offer_ids as unknown[]) ?? []).map((v) => String(v)),
          starts_at,
          ends_at,
          now
        )
      )
    }
    return entries
  } catch {
    return []
  }
}

/**
 * Deals that are running NOW and end inside the horizon, soonest to end first.
 *
 * 🔑 The candidate set is `dealWindowsEndingWithin`'s, not a second query that
 * could drift from it: that reader already owns "active, real `ends_at`, inside
 * the horizon, already started". What it does NOT do is exclude buyer-scoped
 * lists or closed sellers — it is a scarcity read, not a public shelf — so
 * `publicDealsByIds` adjudicates its output here.
 *
 * It returns one row per (list, offer rule), so a deal pricing several offers
 * occupies several rows. A wider pool is fetched than the page needs and the
 * result is cut to `limit` AFTER the rows are folded into deals; a calendar one
 * entry short is better than one whose limit silently counted price rules.
 */
export const runningDeals = async (
  knex: SqlRunner,
  opts: { window_hours?: number; limit?: number; now?: Date } = {}
): Promise<CalendarEntry[]> => {
  const now = opts.now ?? new Date()
  const limit = clamp(opts.limit ?? DEFAULT_LIMIT, 0, MAX_LIMIT)
  const window_hours = clamp(opts.window_hours ?? DEFAULT_WINDOW_HOURS, 0, MAX_WINDOW_HOURS)
  if (limit === 0 || window_hours === 0) return []

  const pool = clamp(limit * 4, limit, MAX_LIMIT * 4)
  const windows = await dealWindowsEndingWithin(knex, window_hours, pool, now)

  // Fold rows into deals, keeping the first ordering the reader gave (ends_at
  // ascending) rather than re-sorting on a value we did not read.
  const order: string[] = []
  for (const w of windows) {
    if (!order.includes(w.price_list_id)) order.push(w.price_list_id)
  }
  if (!order.length) return []

  const publicDeals = await publicDealsByIds(knex, order, now)

  const entries: CalendarEntry[] = []
  for (const price_list_id of order) {
    if (entries.length >= limit) break
    const deal = publicDeals.get(price_list_id)
    // Not public, buyer-scoped, seller closed, or missing an instant — in every
    // case there is no calendar entry, and no entry is the honest answer.
    if (!deal) continue
    const entry = entryOf(
      deal.price_list_id,
      deal.offer_ids,
      deal.starts_at,
      deal.ends_at,
      now
    )
    // The reader said it is running; the stored instants have to agree. If they
    // do not, the row changed underneath the pass and the phase wins.
    if (entry.phase !== "RUNNING") continue
    entries.push(entry)
  }
  return entries
}

/**
 * One deal's calendar entry, for a product or deal page.
 *
 * `null` means there is no entry to render: the list does not exist, is
 * deleted, is missing either instant, is buyer-scoped, belongs to a seller
 * nobody can buy from, or is a draft that has not finished.
 *
 * 🔑 An ENDED deal still returns an entry, with `phase: "ENDED"`. That is the
 * point: a finished deal must render "deal ended", not a 404 a storefront would
 * paper over with a fresh countdown.
 *
 * The instants come from `dealWindow` — the committed reader, which already
 * applies the millisecond rule — so this surface and the countdown route can
 * never disagree about when a deal ends.
 */
export const dealCalendarEntry = async (
  knex: SqlRunner,
  price_list_id: string,
  now: Date = new Date()
): Promise<CalendarEntry | null> => {
  if (!price_list_id) return null

  const window = await dealWindow(knex, price_list_id, now)
  // No end time, or no start time: no calendar entry. `dealWindow` already
  // refuses a list with no `ends_at`; the start is refused here.
  if (!window || !window.starts_at) return null

  const deal = (await publicDealsByIds(knex, [price_list_id], now)).get(price_list_id)
  if (!deal) return null

  const entry = entryOf(
    price_list_id,
    deal.offer_ids,
    window.starts_at,
    window.ends_at,
    now
  )

  // A deal nobody published must not be announced as coming or as running. An
  // ended one is exempt: the sweeper demotes expired lists to `draft`, and a
  // demoted deal is still a deal that ended.
  if (entry.phase !== "ENDED" && deal.status !== "active") return null

  return entry
}

/** The whole calendar: what is coming, and what is on. */
export const dealCalendar = async (
  knex: SqlRunner,
  opts: { window_hours?: number; limit?: number; now?: Date } = {}
): Promise<DealCalendar> => {
  const now = opts.now ?? new Date()
  const window_hours = clamp(opts.window_hours ?? DEFAULT_WINDOW_HOURS, 0, MAX_WINDOW_HOURS)
  const limit = clamp(opts.limit ?? DEFAULT_LIMIT, 0, MAX_LIMIT)
  const [upcoming, running] = await Promise.all([
    upcomingDeals(knex, { window_hours, limit, now }),
    runningDeals(knex, { window_hours, limit, now }),
  ])
  return { server_now: now, window_hours, upcoming, running }
}

/** The wire shape. ISO strings keep the milliseconds; a timestamp does not. */
export const serialiseEntry = (e: CalendarEntry) => ({
  price_list_id: e.price_list_id,
  offer_ids: e.offer_ids,
  starts_at: e.starts_at.toISOString(),
  ends_at: e.ends_at.toISOString(),
  phase: e.phase,
  starts_in_ms: e.starts_in_ms,
  ends_in_ms: e.ends_in_ms,
})
