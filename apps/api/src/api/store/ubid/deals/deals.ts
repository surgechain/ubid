/**
 * Deal countdowns, read from the deal's own `ends_at`.
 *
 * ⛔ THE DESIGN RULE THIS FILE EXISTS FOR: a countdown renders a real
 * `price_list.ends_at` and nothing else. There is no duration here, no stored
 * "deal lasts N hours", and nothing that can produce a *different* end time on
 * a second read — a timer that restarts is the fake-urgency pattern this build
 * refuses. The server states `ended`; the client only renders the instant it
 * is handed, against `server_now` rather than its own clock.
 *
 * ⛔ THE SECOND RULE: a shelf advertising a deal must only carry deals the
 * public price reader would actually honour. `ubid-merchandising`'s
 * `effectivePriceFor` is the reader, and it refuses a list that is draft,
 * outside its window, buyer-scoped (carries `price_list_rule` rows), or simply
 * not the cheapest thing on offer. Rather than restate those rules in SQL and
 * let the two drift, the SQL below only NARROWS to candidates and the reader
 * itself ADJUDICATES every entry: an entry survives only if the reader returns
 * `PROMOTION` for that offer naming that very list. Consistency by
 * construction, not by duplicated predicates.
 */

import { effectivePriceFor } from "../../../../lib/ubid-merchandising"
import { configInt, flagFor } from "../../../../lib/ubid-engagement/flags"
import type { SqlRunner } from "../../../../lib/ubid-engagement/types"

export const SHELF_FLAG = "deals_ending_shelf"
export const COUNTDOWN_FLAG = "deal_countdown"

export const DEFAULT_WINDOW_HOURS = 48
export const DEFAULT_LIMIT = 12
export const MAX_WINDOW_HOURS = 24 * 14
export const MAX_LIMIT = 48

/**
 * 🔑 `pg` hands back a `Date` for timestamptz. Stringifying it first DROPS the
 * milliseconds, which would put a countdown up to 999ms out. This mirrors the
 * helper in `ubid-engagement/scarcity.ts` — that module is owned elsewhere and
 * does not export it, so the pattern is repeated rather than the rule bent.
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

export interface ShelfSettings {
  enabled: boolean
  window_hours: number
  limit: number
}

/** Flags fail closed, so an unreadable flag yields a shelf that shows nothing. */
export const shelfSettings = async (knex: SqlRunner): Promise<ShelfSettings> => {
  const flag = await flagFor(knex, SHELF_FLAG)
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

export interface DealCountdown {
  price_list_id: string
  /** The deal's own end time, to the millisecond. */
  ends_at: Date
  starts_at: Date | null
  /** Stated by the server. A client clock cannot keep a finished deal alive. */
  ended: boolean
  /** Server-computed, and zero once ended — never negative. */
  remaining_ms: number
}

export interface EndingSoonEntry extends DealCountdown {
  offer_id: string
  /** The price the public reader returns for this offer, in minor units. */
  amount_minor: number
  currency_code: string
}

interface CandidateRow {
  price_list_id: unknown
  offer_id: unknown
  starts_at: unknown
  ends_at: unknown
}

/**
 * The seller predicate from `ubid-merchandising/visible-offers`, restated
 * against the injected instant rather than `now()` so a test can pin it.
 */
const VISIBLE_SELLER = `
  JOIN offer o  ON o.id = pr.value AND o.deleted_at IS NULL
  JOIN seller s ON s.id = o.seller_id AND s.deleted_at IS NULL
               AND s.status = 'open'
               AND (s.closed_from IS NULL OR s.closed_from > :now)
               AND (s.closed_to   IS NULL OR s.closed_to   < :now)`

/**
 * Candidate (deal, offer) pairs whose real `ends_at` falls inside the window.
 *
 * Narrowing only. Every exclusion here is one the price reader also makes, so
 * a candidate that slips through is still rejected by the adjudication below;
 * the point of the clauses is to keep the pool small, not to be the authority.
 */
const candidatesEndingWithin = async (
  knex: SqlRunner,
  currency_code: string,
  window_hours: number,
  pool: number,
  now: Date
): Promise<Array<{ price_list_id: string; offer_id: string; ends_at: Date; starts_at: Date | null }>> => {
  const { rows } = await knex.raw(
    `SELECT c.price_list_id, c.offer_id, c.starts_at, c.ends_at
       FROM (
         SELECT DISTINCT pl.id AS price_list_id, pr.value AS offer_id,
                pl.starts_at, pl.ends_at
           FROM price_list pl
           JOIN price p ON p.price_list_id = pl.id AND p.deleted_at IS NULL
                       AND p.currency_code = :cur
           JOIN price_rule pr ON pr.price_id = p.id AND pr.attribute = 'offer_id'
                             AND pr.deleted_at IS NULL
           ${VISIBLE_SELLER}
          WHERE pl.deleted_at IS NULL
            AND pl.status = 'active'
            AND pl.ends_at IS NOT NULL
            AND pl.ends_at >  :now
            AND pl.ends_at <= :until
            AND (pl.starts_at IS NULL OR pl.starts_at <= :now)
            AND NOT EXISTS (
                  SELECT 1 FROM price_list_rule plr
                   WHERE plr.price_list_id = pl.id AND plr.deleted_at IS NULL)
       ) c
      ORDER BY c.ends_at ASC, c.price_list_id ASC, c.offer_id ASC
      LIMIT :pool`,
    {
      cur: currency_code,
      now,
      until: new Date(now.getTime() + window_hours * 3600_000),
      pool,
    }
  )
  const out: Array<{ price_list_id: string; offer_id: string; ends_at: Date; starts_at: Date | null }> = []
  for (const r of rows as unknown as CandidateRow[]) {
    const ends_at = asDate(r.ends_at)
    if (!ends_at) continue
    out.push({
      price_list_id: String(r.price_list_id),
      offer_id: String(r.offer_id),
      ends_at,
      starts_at: asDate(r.starts_at),
    })
  }
  return out
}

/**
 * The "deals ending soon" shelf.
 *
 * Soonest first. An already-ended deal cannot appear — the window opens
 * strictly after `now`, and the reader would refuse its price anyway.
 */
export const dealsEndingSoon = async (
  knex: SqlRunner,
  opts: {
    currency_code: string
    window_hours?: number
    limit?: number
    now?: Date
  }
): Promise<EndingSoonEntry[]> => {
  const now = opts.now ?? new Date()
  const currency_code = opts.currency_code.toLowerCase()
  const limit = clamp(opts.limit ?? DEFAULT_LIMIT, 0, MAX_LIMIT)
  const window_hours = clamp(
    opts.window_hours ?? DEFAULT_WINDOW_HOURS,
    0,
    MAX_WINDOW_HOURS
  )
  if (limit === 0 || window_hours === 0) return []

  // A wider pool than the page, because adjudication drops candidates the
  // reader will not honour and a shelf short of its limit is better than one
  // carrying a deal nobody can actually buy.
  const pool = clamp(limit * 4, limit, MAX_LIMIT * 4)
  const candidates = await candidatesEndingWithin(
    knex,
    currency_code,
    window_hours,
    pool,
    now
  )

  const entries: EndingSoonEntry[] = []
  for (const candidate of candidates) {
    if (entries.length >= limit) break
    const effective = await effectivePriceFor(
      knex,
      candidate.offer_id,
      currency_code,
      now
    )
    // 🔑 The reader's verdict, not ours. If it answers BASE, or names a
    // different list, then this deal is not the price a buyer would be given
    // and the shelf must not advertise its countdown.
    if (
      !effective ||
      effective.source !== "PROMOTION" ||
      effective.price_list_id !== candidate.price_list_id
    ) {
      continue
    }
    entries.push({
      price_list_id: candidate.price_list_id,
      offer_id: candidate.offer_id,
      ends_at: candidate.ends_at,
      starts_at: candidate.starts_at,
      ended: false,
      remaining_ms: candidate.ends_at.getTime() - now.getTime(),
      amount_minor: effective.amount_minor,
      currency_code,
    })
  }
  return entries
}

interface DealRow {
  id: unknown
  status: unknown
  starts_at: unknown
  ends_at: unknown
}

/**
 * The countdown for one deal, for a product or deal page.
 *
 * `null` means there is no public countdown to render: the list does not
 * exist, is deleted, carries no end time, is buyer-scoped, or is a deal that
 * has not become public — a draft, or one whose `starts_at` is still ahead.
 *
 * 🔑 An ENDED deal still returns a payload, with `ended: true`. That is the
 * whole point: an expired deal must render "deal ended", not a negative timer
 * and not a 404 that a storefront would paper over with a fresh countdown. It
 * is also why `status` is not required to be `active` once the end time has
 * passed — the price-list sweeper demotes expired lists to `draft`, and a
 * demoted deal is still a deal that ended.
 */
export const dealCountdown = async (
  knex: SqlRunner,
  price_list_id: string,
  now: Date = new Date()
): Promise<DealCountdown | null> => {
  const { rows } = await knex.raw(
    `SELECT pl.id, pl.status, pl.starts_at, pl.ends_at
       FROM price_list pl
      WHERE pl.id = :id
        AND pl.deleted_at IS NULL
        AND pl.ends_at IS NOT NULL
        AND NOT EXISTS (
              SELECT 1 FROM price_list_rule plr
               WHERE plr.price_list_id = pl.id AND plr.deleted_at IS NULL)`,
    { id: price_list_id }
  )
  const row = rows[0] as unknown as DealRow | undefined
  if (!row) return null

  const ends_at = asDate(row.ends_at)
  if (!ends_at) return null
  const starts_at = asDate(row.starts_at)
  const ended = ends_at.getTime() <= now.getTime()

  if (!ended) {
    const live =
      String(row.status) === "active" &&
      (starts_at === null || starts_at.getTime() <= now.getTime())
    if (!live) return null
  }

  return {
    price_list_id: String(row.id),
    ends_at,
    starts_at,
    ended,
    remaining_ms: ended ? 0 : ends_at.getTime() - now.getTime(),
  }
}

/** The wire shape. Dates become ISO strings, which keep the milliseconds. */
export const serialiseCountdown = (c: DealCountdown) => ({
  price_list_id: c.price_list_id,
  ends_at: c.ends_at.toISOString(),
  starts_at: c.starts_at ? c.starts_at.toISOString() : null,
  ended: c.ended,
  remaining_ms: c.remaining_ms,
})

export const serialiseEntry = (e: EndingSoonEntry) => ({
  ...serialiseCountdown(e),
  offer_id: e.offer_id,
  amount_minor: e.amount_minor,
  currency_code: e.currency_code,
})
