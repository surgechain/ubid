/**
 * C-12 · Price history.
 *
 * The recorder itself is a database trigger (see the migration) so that no
 * write path can bypass it. This module is everything around it: establishing
 * the baseline, reconstructing a price at a point in time, and substantiating
 * — or refusing — a discount claim.
 *
 * ⚖️ Two owner rulings are owed and are deliberately NOT assumed here:
 * retention period, and whether history is buyer-visible. The defaults are
 * retain-everything and not-buyer-visible, which are the reversible choices.
 */

export class UnsubstantiatedClaim extends Error {
  constructor(reason: string) {
    super(`refusing to make a price claim: ${reason}`)
    this.name = "UnsubstantiatedClaim"
  }
}

export type ChangeType = "BASELINE" | "CREATED" | "UPDATED" | "DELETED"

export interface PriceHistoryRow {
  id: string
  price_id: string
  price_set_id: string | null
  price_list_id: string | null
  currency_code: string
  amount_minor: string | number | null
  change_type: ChangeType
  previous_amount_minor: string | number | null
  observed_at: string | Date
}

const toMinor = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number(v)

/**
 * Establish the starting point.
 *
 * History cannot be back-filled, so the honest thing is to record today's
 * prices once, marked BASELINE, and never claim anything before that moment.
 * Idempotent: running it twice does not double the baseline, because a second
 * baseline would imply a price change that never happened.
 */
export const establishBaseline = async (knex: any): Promise<{ recorded: number; skipped: boolean }> => {
  const { rows: existing } = await knex.raw(
    `SELECT count(*)::int c FROM ubid_price_history WHERE change_type = 'BASELINE'`
  )
  if (existing[0].c > 0) return { recorded: 0, skipped: true }

  const { rows } = await knex.raw(
    `INSERT INTO ubid_price_history
       (price_id, price_set_id, price_list_id, currency_code, amount_minor,
        min_quantity, max_quantity, rules_count, change_type)
     SELECT id, price_set_id, price_list_id, currency_code,
            round(amount * 100), min_quantity, max_quantity, rules_count, 'BASELINE'
       FROM price
      WHERE deleted_at IS NULL
     RETURNING 1`
  )
  return { recorded: rows.length, skipped: false }
}

/**
 * What a price WAS at a moment in time.
 *
 * Returns null rather than a guess when the moment predates recording — the
 * whole point of C-12 is that uBid never shows a "was" price it cannot back.
 */
export const priceAt = async (
  knex: any, price_id: string, at: Date | string
): Promise<{ amount_minor: number | null; observed_at: Date; change_type: ChangeType } | null> => {
  const { rows } = await knex.raw(
    `SELECT amount_minor, observed_at, change_type
       FROM ubid_price_history
      WHERE price_id = :p AND observed_at <= :at
      ORDER BY observed_at DESC, id DESC
      LIMIT 1`,
    { p: price_id, at }
  )
  if (!rows[0]) return null
  return {
    amount_minor: toMinor(rows[0].amount_minor),
    observed_at: new Date(rows[0].observed_at),
    change_type: rows[0].change_type,
  }
}

/** Every recorded change for a price, oldest first. */
export const historyFor = async (knex: any, price_id: string): Promise<PriceHistoryRow[]> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_price_history WHERE price_id = :p ORDER BY observed_at ASC, id ASC`,
    { p: price_id }
  )
  return rows
}

/**
 * The highest price actually recorded in a window.
 *
 * This is what a "was" price may be drawn from — a number someone could have
 * paid, within a stated window, not the largest number ever seen.
 */
export const highestRecorded = async (
  knex: any, price_id: string, since: Date | string
): Promise<number | null> => {
  const { rows } = await knex.raw(
    `SELECT max(amount_minor) m FROM ubid_price_history
      WHERE price_id = :p AND observed_at >= :since AND amount_minor IS NOT NULL`,
    { p: price_id, since }
  )
  return rows[0]?.m === null || rows[0]?.m === undefined ? null : Number(rows[0].m)
}

export interface Substantiation {
  was_minor: number
  now_minor: number
  discount_pct: number
  window_start: Date
  observed_at: Date
}

/**
 * Substantiate a discount claim, or refuse it.
 *
 * 🔑 The refusals are the feature. A strikethrough that cannot be traced to a
 * recorded price is a marketing number, and the roadmap's rule for this card is
 * "never show a percentage uBid cannot back".
 */
export const substantiateDiscount = async (
  knex: any,
  price_id: string,
  current_minor: number,
  window_start: Date | string
): Promise<Substantiation> => {
  const { rows } = await knex.raw(
    `SELECT amount_minor, observed_at FROM ubid_price_history
      WHERE price_id = :p AND observed_at >= :since AND amount_minor IS NOT NULL
      ORDER BY amount_minor DESC, observed_at DESC LIMIT 1`,
    { p: price_id, since: window_start }
  )
  if (!rows[0]) {
    throw new UnsubstantiatedClaim(
      `no price recorded for ${price_id} since ${new Date(window_start).toISOString()}`
    )
  }
  const was = Number(rows[0].amount_minor)
  const firstEver = await knex.raw(
    `SELECT change_type FROM ubid_price_history
      WHERE price_id = :p ORDER BY observed_at ASC, id ASC LIMIT 1`,
    { p: price_id }
  )
  // A BASELINE is where recording began, not a price we watched anyone be
  // offered. Using it as a "was" would claim knowledge of a period we have
  // none of — the one dishonest move this whole card exists to prevent.
  if (firstEver.rows[0]?.change_type === "BASELINE" && rows.length === 1) {
    const { rows: observed } = await knex.raw(
      `SELECT count(*)::int c FROM ubid_price_history
        WHERE price_id = :p AND change_type <> 'BASELINE' AND observed_at >= :since`,
      { p: price_id, since: window_start }
    )
    if (observed[0].c === 0) {
      throw new UnsubstantiatedClaim(
        `only a BASELINE exists for ${price_id}; no observed price change to back a discount`
      )
    }
  }
  if (was <= current_minor) {
    throw new UnsubstantiatedClaim(
      `recorded high (${was}) is not above the current price (${current_minor}) — there is no discount`
    )
  }
  return {
    was_minor: was,
    now_minor: current_minor,
    // Rounded down: overstating a discount by a rounding step is the error
    // that matters to a buyer, and to a regulator.
    discount_pct: Math.floor(((was - current_minor) / was) * 100),
    window_start: new Date(window_start),
    observed_at: new Date(rows[0].observed_at),
  }
}

/**
 * Reconciliation: is anything live missing from history?
 *
 * The trigger swallows its own errors so a recording failure can never break a
 * price write. That is the right trade, but it means a gap is possible — so it
 * has to be detectable. This is how.
 */
export const findUnrecordedPrices = async (knex: any): Promise<Array<{ price_id: string }>> => {
  const { rows } = await knex.raw(
    `SELECT p.id AS price_id
       FROM price p
       LEFT JOIN ubid_price_history h ON h.price_id = p.id
      WHERE p.deleted_at IS NULL AND h.id IS NULL`
  )
  return rows
}

/** Does the newest recorded amount agree with the live price? */
export const findDivergedPrices = async (
  knex: any
): Promise<Array<{ price_id: string; live_minor: number; recorded_minor: number | null }>> => {
  const { rows } = await knex.raw(
    `SELECT p.id AS price_id,
            round(p.amount * 100)::bigint AS live_minor,
            h.amount_minor AS recorded_minor
       FROM price p
       JOIN LATERAL (
         SELECT amount_minor FROM ubid_price_history
          WHERE price_id = p.id ORDER BY observed_at DESC, id DESC LIMIT 1
       ) h ON true
      WHERE p.deleted_at IS NULL
        AND (h.amount_minor IS NULL OR h.amount_minor <> round(p.amount * 100)::bigint)`
  )
  return rows.map((r: any) => ({
    price_id: r.price_id,
    live_minor: Number(r.live_minor),
    recorded_minor: toMinor(r.recorded_minor),
  }))
}
