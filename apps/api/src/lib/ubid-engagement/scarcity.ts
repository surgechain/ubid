import type { DealWindow, ScarcitySignal, SqlRunner } from "./types"

/**
 * `pg` already hands back a Date for timestamptz. Stringifying it first drops
 * the milliseconds, which would put a countdown up to 999ms out — small, but
 * this is the one number the whole feature claims is exact.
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
 * Real scarcity, read from real tables.
 *
 * ⛔ THE DESIGN RULE THIS FILE EXISTS FOR: every number here is derived from
 * inventory, orders, carts or a deal's own `ends_at`. There is no randomness,
 * no stored counter, no floor, no multiplier and no "minimum believable"
 * padding anywhere in this module. A fabricated scarcity number is a dark
 * pattern, and it also breaks the first time a buyer counts for themselves.
 *
 * 🔑 Unknown is not zero. Where stock cannot be established the signal carries
 * `null`, and a surface must then show NOTHING. Rendering "only 0 left" or
 * silently treating a failed read as plenty are both lies of a different shape.
 */

/** Sellable stock for an offer: stocked minus reserved, across its locations. */
export const stockForOffer = async (
  knex: SqlRunner,
  offer_id: string
): Promise<number | null> => {
  try {
    const { rows } = await knex.raw(
      `SELECT sum(il.stocked_quantity - il.reserved_quantity)::bigint AS available,
              count(*)::int AS levels
         FROM offer_inventory_item oii
         JOIN inventory_level il ON il.inventory_item_id = oii.inventory_item_id
                                AND il.deleted_at IS NULL
        WHERE oii.offer_id = :o AND oii.deleted_at IS NULL`,
      { o: offer_id }
    )
    const row = rows[0]
    // No inventory rows at all means stock is unknown for this offer, not zero.
    if (!row || Number(row.levels ?? 0) === 0) return null
    const available = Number(row.available ?? 0)
    return Number.isFinite(available) ? Math.max(0, available) : null
  } catch {
    return null
  }
}

/**
 * Units of an offer actually ordered inside a window. Real orders only.
 *
 * 🚨 The original version of this query was WRONG against the real schema and
 * threw on every call, while its catch returned 0 — so "N sold" was silently
 * and permanently zero. The quantity and the order link live on `order_item`,
 * not `order_line_item`, and the link column is `order_line_item_id`. It
 * shipped because the unit tests created only the tables they joined.
 *
 * 🔑 A failed read now returns null, not 0. Returning 0 made a broken query
 * indistinguishable from a product nobody bought, which is the same "unknown
 * became a number" fault this module refuses everywhere else.
 */
export const soldSince = async (
  knex: SqlRunner,
  offer_id: string,
  since: Date
): Promise<number | null> => {
  try {
    const { rows } = await knex.raw(
      `SELECT COALESCE(sum(oi.quantity), 0)::bigint AS sold
         FROM order_order_line_item_offer_offer link
         JOIN order_item oi ON oi.item_id = link.order_line_item_id
         JOIN "order" o ON o.id = oi.order_id
                       AND o.version = oi.version
                       AND o.deleted_at IS NULL
                       AND o.canceled_at IS NULL
        WHERE link.offer_id = :o
          AND link.deleted_at IS NULL
          AND o.created_at >= :since`,
      { o: offer_id, since }
    )
    return Number(rows[0]?.sold ?? 0)
  } catch {
    return null
  }
}

/**
 * How many LIVE carts currently hold this offer.
 *
 * 🔑 Bounded by recency. An unbounded count includes carts abandoned months
 * ago — 154 of 158 carts in this database are over 30 days stale — so
 * "N people have this in their cart" would be mostly dead carts, which is a
 * true number used to tell an untrue story.
 */
export const CART_RECENCY_HOURS = 48

export const cartsHolding = async (
  knex: SqlRunner,
  offer_id: string,
  now: Date = new Date()
): Promise<number | null> => {
  try {
    const { rows } = await knex.raw(
      `SELECT count(DISTINCT cli.cart_id)::int AS carts
         FROM cart_line_item_offer_offer link
         JOIN cart_line_item cli ON cli.id = link.line_item_id AND cli.deleted_at IS NULL
         JOIN cart c ON c.id = cli.cart_id AND c.deleted_at IS NULL AND c.completed_at IS NULL
        WHERE link.offer_id = :o AND link.deleted_at IS NULL
          AND c.updated_at >= :since`,
      { o: offer_id, since: new Date(now.getTime() - CART_RECENCY_HOURS * 3600_000) }
    )
    return Number(rows[0]?.carts ?? 0)
  } catch {
    return null
  }
}

const hoursAgo = (h: number, now: Date) => new Date(now.getTime() - h * 3600_000)

export const scarcityFor = async (
  knex: SqlRunner,
  offer_id: string,
  variant_id: string,
  now: Date = new Date()
): Promise<ScarcitySignal> => ({
  variant_id,
  stock: await stockForOffer(knex, offer_id),
  sold_24h: await soldSince(knex, offer_id, hoursAgo(24, now)),
  carts_now: await cartsHolding(knex, offer_id, now),
})

/**
 * Deals with a real end time.
 *
 * A countdown renders `ends_at` and nothing else. There is no duration, no
 * "resets daily" and no client-side clock here — a timer that restarts is the
 * fake-urgency pattern this build refuses.
 */
export const dealWindowsEndingWithin = async (
  knex: SqlRunner,
  hours: number,
  limit: number,
  now: Date = new Date()
): Promise<DealWindow[]> => {
  try {
    const { rows } = await knex.raw(
      `SELECT pl.id AS price_list_id, pl.starts_at, pl.ends_at, pr.value AS offer_id
         FROM price_list pl
         LEFT JOIN price p ON p.price_list_id = pl.id AND p.deleted_at IS NULL
         LEFT JOIN price_rule pr ON pr.price_id = p.id AND pr.attribute = 'offer_id'
                                AND pr.deleted_at IS NULL
        WHERE pl.deleted_at IS NULL
          AND pl.status = 'active'
          AND pl.ends_at IS NOT NULL
          AND pl.ends_at > :now
          AND pl.ends_at <= :until
          AND (pl.starts_at IS NULL OR pl.starts_at <= :now)
        ORDER BY pl.ends_at ASC
        LIMIT :limit`,
      { now, until: new Date(now.getTime() + hours * 3600_000), limit }
    )
    return rows.map((r) => ({
      price_list_id: String(r.price_list_id),
      offer_id: r.offer_id ? String(r.offer_id) : null,
      ends_at: asDate(r.ends_at) as Date,
      starts_at: asDate(r.starts_at),
      ended: false,
    }))
  } catch {
    return []
  }
}

/** The window for one deal, including whether it has already ended. */
export const dealWindow = async (
  knex: SqlRunner,
  price_list_id: string,
  now: Date = new Date()
): Promise<DealWindow | null> => {
  try {
    const { rows } = await knex.raw(
      `SELECT id, starts_at, ends_at FROM price_list
        WHERE id = :id AND deleted_at IS NULL AND ends_at IS NOT NULL`,
      { id: price_list_id }
    )
    const row = rows[0]
    if (!row) return null
    const ends_at = asDate(row.ends_at)
    if (!ends_at) return null
    return {
      price_list_id: String(row.id),
      offer_id: null,
      ends_at,
      starts_at: asDate(row.starts_at),
      // Stated by the server from the real end time, so a client clock cannot
      // keep a finished deal alive.
      ended: ends_at.getTime() <= now.getTime(),
    }
  } catch {
    return null
  }
}
