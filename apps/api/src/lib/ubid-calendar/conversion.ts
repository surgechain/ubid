/**
 * Phase 4 · what a seller's own deal actually did.
 *
 * ⛔ THE ISOLATION RULE THIS FILE EXISTS FOR: a seller must never see another
 * seller's numbers, and the scope is enforced IN SQL — in the WHERE and JOIN
 * clauses of the very statements that produce the figures — never as a
 * condition in a handler. This follows `variantsOfferedBySeller`
 * (../ubid-shipping/repo.ts:293): a caller that forgets the check cannot widen
 * it, because the rows simply are not found. Three scopings are applied, and
 * each is load-bearing:
 *
 *   1. `pricing_price_list_seller_seller.seller_id = :s` — this seller owns the
 *      price list (the ownership link C-9 writes).
 *   2. `offer.seller_id = :s` on the offers the list prices — this seller owns
 *      the things the list discounts.
 *   3. 🔑 `offer.seller_id = :s` AGAIN, inside the order read itself. The offer
 *      ids handed to that query already passed (2), but provenance is not a
 *      control: if a future caller ever passes ids from somewhere else, the sum
 *      still cannot cross a seller boundary, because the join refuses the row.
 *
 * ⛔ THE ORDER JOIN. Quantity and the order link live on `order_item`, and the
 * link column is `order_line_item_id` — NOT `line_item_id` on
 * `order_line_item`. The wrong join throws, and a `catch` returning 0 made "N
 * sold" permanently and silently zero once already (see the header of
 * `soldSince` in ../ubid-engagement/scarcity.ts, from which the query below is
 * copied). So:
 *
 * 🔑 A FAILED READ RETURNS NULL, NEVER 0. A broken query must not be
 * indistinguishable from a deal nobody bought — least of all on the screen a
 * seller uses to decide whether to run another one.
 *
 * 🔑 WHAT "OUTSIDE THE WINDOW" MEANS, and why it is bounded. The comparison is
 * against the equal-length stretch of time immediately BEFORE the deal opened.
 * An unbounded "everything else" would pit a six-hour deal against the offer's
 * entire lifetime and render every deal ever run as a collapse in sales. Both
 * bounds are returned so the seller can see exactly what was compared, and no
 * ratio is computed — a multiple off a zero baseline is not a number.
 */

import { phaseAt } from "./calendar"
import type { DealConversion, DealPhase, SqlRunner } from "./types"

export class DealConversionRejected extends Error {
  readonly status: number
  constructor(reason: string, status = 400) {
    super(`deal conversion refused — ${reason}`)
    this.name = "DealConversionRejected"
    this.status = status
  }
}

/** The most deals one response will report on. */
export const MAX_DEALS = 50
export const DEFAULT_DEALS = 20

/**
 * `pg` hands back a Date for timestamptz; stringifying it DROPS the
 * milliseconds, and these instants are the boundaries the units are counted
 * between. Repeated from `calendar.ts` for the reason stated there.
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
 * Units of the SELLER'S OWN offers ordered inside `[from, to)`. Real orders only.
 *
 * Copied from `soldSince` (../ubid-engagement/scarcity.ts) rather than written
 * afresh — that query is the corrected one, and a second attempt at this join
 * is how the bug came back the first time. The differences are deliberate and
 * only two: a half-open range instead of a lower bound, and the seller scoping
 * described in this file's header.
 *
 * 🔑 Returns `null` when the read fails. Never 0.
 */
export const unitsSoldForSellerOffers = async (
  knex: SqlRunner,
  seller_id: string,
  offer_ids: string[],
  from: Date,
  to: Date
): Promise<number | null> => {
  if (!seller_id) {
    throw new DealConversionRejected(
      "seller_id is required to read conversion — an unscoped order sum is another seller's data",
      401
    )
  }
  // No offers is not "nobody bought anything": it is nothing to count. The
  // distinction is the whole point of this module's nulls.
  if (!offer_ids.length) return null
  // An empty or inverted range cannot contain an order. Answering 0 would
  // present "we did not look" as "nothing happened".
  if (to.getTime() <= from.getTime()) return null

  try {
    const { rows } = await knex.raw(
      `SELECT COALESCE(sum(oi.quantity), 0)::bigint AS units
         FROM order_order_line_item_offer_offer link
         -- 🔒 Scoping (3): the sum cannot cross a seller boundary even if the
         -- offer ids came from somewhere this module did not scope.
         JOIN offer sofr ON sofr.id = link.offer_id
                        AND sofr.seller_id = :s
                        AND sofr.deleted_at IS NULL
         -- ⛔ quantity and the order link are on order_item, and the link
         -- column is order_line_item_id. Not line_item_id on order_line_item.
         JOIN order_item oi ON oi.item_id = link.order_line_item_id
         JOIN "order" o ON o.id = oi.order_id
                       AND o.version = oi.version
                       AND o.deleted_at IS NULL
                       AND o.canceled_at IS NULL
        WHERE link.offer_id = ANY(:offers)
          AND link.deleted_at IS NULL
          AND o.created_at >= :from
          AND o.created_at <  :to`,
      { s: seller_id, offers: offer_ids, from, to }
    )
    const units = Number(rows[0]?.units ?? 0)
    return Number.isFinite(units) ? units : null
  } catch {
    // 🔑 Unknown, not zero. A seller shown "0 sold" by a broken query would
    // conclude their deal failed.
    return null
  }
}

interface SellerDealRow {
  price_list_id: string
  status: string
  starts_at: Date
  ends_at: Date
  offer_ids: string[]
}

/**
 * 🔒 The seller's OWN deals, found on two independent SQL scopings — the
 * ownership link says this seller owns the list, and the `offer` relation says
 * this seller owns what the list prices. Either alone would be a weaker claim
 * than the invariant needs; this is the same pairing `ownedDeal`
 * (../ubid-merchandising/flash-deals.ts) makes on the write path.
 *
 * A deal missing either instant is absent: there is no window to measure
 * inside, and no stretch before it to compare against.
 */
const sellerDeals = async (
  knex: SqlRunner,
  seller_id: string,
  opts: { price_list_id?: string | null; limit: number }
): Promise<SellerDealRow[]> => {
  const { rows } = await knex.raw(
    `SELECT pl.id AS price_list_id, pl.status, pl.starts_at, pl.ends_at,
            array_agg(DISTINCT pr.value) AS offer_ids
       FROM price_list pl
       JOIN pricing_price_list_seller_seller pls
            ON pls.price_list_id = pl.id
           AND pls.seller_id = :s
           AND pls.deleted_at IS NULL
       JOIN price p ON p.price_list_id = pl.id AND p.deleted_at IS NULL
       JOIN price_rule pr ON pr.price_id = p.id AND pr.attribute = 'offer_id'
                         AND pr.deleted_at IS NULL
       JOIN offer o ON o.id = pr.value AND o.seller_id = :s AND o.deleted_at IS NULL
      WHERE pl.deleted_at IS NULL
        AND pl.starts_at IS NOT NULL
        AND pl.ends_at   IS NOT NULL
        AND (:id::text IS NULL OR pl.id = :id)
      GROUP BY pl.id, pl.status, pl.starts_at, pl.ends_at
      ORDER BY pl.starts_at DESC, pl.id DESC
      LIMIT :limit`,
    { s: seller_id, id: opts.price_list_id ?? null, limit: opts.limit }
  )
  const out: SellerDealRow[] = []
  for (const row of rows) {
    const starts_at = asDate(row.starts_at)
    const ends_at = asDate(row.ends_at)
    if (!starts_at || !ends_at) continue
    out.push({
      price_list_id: String(row.price_list_id),
      status: String(row.status),
      starts_at,
      ends_at,
      offer_ids: ((row.offer_ids as unknown[]) ?? []).map((v) => String(v)),
    })
  }
  return out
}

/**
 * The two windows a deal is judged on.
 *
 * `window` is the part of the deal that has actually happened — it stops at
 * `now` for a running deal, because counting a window that has not finished as
 * though it had would understate every live deal. `baseline` is the equal
 * stretch immediately before it opened.
 */
const windowsFor = (starts_at: Date, ends_at: Date, now: Date) => {
  const window_from = starts_at
  const window_to = new Date(Math.min(ends_at.getTime(), now.getTime()))
  const elapsed_ms = Math.max(0, window_to.getTime() - window_from.getTime())
  return {
    window_from,
    window_to,
    elapsed_ms,
    baseline_from: new Date(window_from.getTime() - elapsed_ms),
    baseline_to: window_from,
  }
}

const conversionOf = async (
  knex: SqlRunner,
  seller_id: string,
  deal: SellerDealRow,
  now: Date
): Promise<DealConversion> => {
  const phase: DealPhase = phaseAt(deal.starts_at, deal.ends_at, now)
  const w = windowsFor(deal.starts_at, deal.ends_at, now)

  const base = {
    price_list_id: deal.price_list_id,
    seller_id,
    offer_ids: deal.offer_ids,
    starts_at: deal.starts_at,
    ends_at: deal.ends_at,
    phase,
    ...w,
  }

  // The window has not opened. Nothing has had the chance to happen, so there
  // is nothing to report — and reporting `0` would dress "not yet measured" up
  // as "nobody bought it", which is the fault this whole lane refuses.
  if (w.elapsed_ms <= 0) {
    return {
      ...base,
      measurable: false,
      read_failed: false,
      units_in_window: null,
      units_before_window: null,
    }
  }

  const units_in_window = await unitsSoldForSellerOffers(
    knex,
    seller_id,
    deal.offer_ids,
    w.window_from,
    w.window_to
  )
  const units_before_window = await unitsSoldForSellerOffers(
    knex,
    seller_id,
    deal.offer_ids,
    w.baseline_from,
    w.baseline_to
  )

  return {
    ...base,
    measurable: true,
    // Either side failing makes the comparison unsafe to read, and the flag
    // says so rather than leaving a caller to infer it from a null.
    read_failed: units_in_window === null || units_before_window === null,
    units_in_window,
    units_before_window,
  }
}

/**
 * One of the seller's own deals, with its real conversion.
 *
 * `null` means this seller has no such deal — which is also the answer when the
 * deal belongs to somebody else. The two are deliberately indistinguishable: a
 * seller must not be able to learn that another seller's deal exists by asking
 * about its id.
 */
export const sellerDealConversion = async (
  knex: SqlRunner,
  seller_id: string,
  price_list_id: string,
  now: Date = new Date()
): Promise<DealConversion | null> => {
  if (!seller_id) {
    throw new DealConversionRejected(
      "a seller must be resolved before any deal numbers are read",
      401
    )
  }
  if (!price_list_id) return null
  const deals = await sellerDeals(knex, seller_id, { price_list_id, limit: 1 })
  if (!deals[0]) return null
  return conversionOf(knex, seller_id, deals[0], now)
}

/** All of the seller's own deals, most recently scheduled first. */
export const sellerDealConversions = async (
  knex: SqlRunner,
  seller_id: string,
  opts: { limit?: number; now?: Date } = {}
): Promise<DealConversion[]> => {
  if (!seller_id) {
    throw new DealConversionRejected(
      "a seller must be resolved before any deal numbers are read",
      401
    )
  }
  const now = opts.now ?? new Date()
  const limit = Math.min(Math.max(opts.limit ?? DEFAULT_DEALS, 1), MAX_DEALS)
  const deals = await sellerDeals(knex, seller_id, { limit })
  const out: DealConversion[] = []
  for (const deal of deals) {
    out.push(await conversionOf(knex, seller_id, deal, now))
  }
  return out
}

/** The wire shape. ISO strings keep the milliseconds; a timestamp does not. */
export const serialiseConversion = (c: DealConversion) => ({
  price_list_id: c.price_list_id,
  offer_ids: c.offer_ids,
  starts_at: c.starts_at.toISOString(),
  ends_at: c.ends_at.toISOString(),
  phase: c.phase,
  window_from: c.window_from.toISOString(),
  window_to: c.window_to.toISOString(),
  baseline_from: c.baseline_from.toISOString(),
  baseline_to: c.baseline_to.toISOString(),
  elapsed_ms: c.elapsed_ms,
  measurable: c.measurable,
  read_failed: c.read_failed,
  // 🔑 null, never 0. A surface must show nothing where these are null.
  units_in_window: c.units_in_window,
  units_before_window: c.units_before_window,
})
