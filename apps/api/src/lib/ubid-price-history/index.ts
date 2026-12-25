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
 * A diagnostic only. It is deliberately NOT the source of a "was" price: see
 * `referencePriceFor` for why the highest recorded price is the one number a
 * seller can manufacture at will.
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

type SqlRunner = {
  raw: (
    sql: string,
    binds?: Record<string, unknown>
  ) => Promise<{ rows: Array<Record<string, unknown>> }>
}

/**
 * How far back a reference price may be drawn from.
 *
 * This is the N of the rule below: the reference is the lowest price of the
 * prior N days. 30 is the Omnibus Directive's period, and the period the
 * roadmap's "was" copy already implies.
 */
export const REFERENCE_WINDOW_DAYS = 30

/**
 * The reference price a "was" may be drawn from, or null.
 *
 * ⚖️ The rule is Omnibus: the reference is the LOWEST price recorded in the
 * window, not the highest. Taking the highest was the defect — a seller could
 * raise the base to any number, drop it back a second later, and the spike
 * stood as a "was" for the next 30 days even though nobody could ever have
 * paid it. A duration requirement would be the other way to close that, but
 * the lowest-price rule needs none and is the stronger of the two: a brief
 * spike can never BE the minimum, and a brief dip can only lower the reference,
 * which understates the discount. The only way to raise the reference is to
 * actually hold a higher price for the whole window — which is exactly the
 * thing a "was" claims happened.
 *
 * Two exclusions on top of it:
 * - BASELINE rows are never candidates. A baseline is where recording began,
 *   not a price we watched anyone be offered.
 * - Amounts at or below the current price are never candidates: the reference
 *   has to be a price the current one is a reduction FROM. Excluding them is
 *   what makes "lowest" mean "lowest price above today's", rather than
 *   collapsing onto the sale price itself.
 */
export const referencePriceFor = async (
  knex: SqlRunner,
  price_id: string,
  current_minor: number,
  window_start: Date | string
): Promise<{ amount_minor: number; observed_at: Date } | null> => {
  const { rows } = await knex.raw(
    `SELECT amount_minor, observed_at FROM ubid_price_history
      WHERE price_id = :p AND observed_at >= :since AND amount_minor IS NOT NULL
        AND change_type <> 'BASELINE'
        AND amount_minor > :current
      ORDER BY amount_minor ASC, observed_at ASC
      LIMIT 1`,
    { p: price_id, since: window_start, current: current_minor }
  )
  if (!rows[0]) return null
  return {
    amount_minor: Number(rows[0].amount_minor),
    observed_at: new Date(rows[0].observed_at as string | Date),
  }
}

/**
 * Substantiate a discount claim, or refuse it.
 *
 * 🔑 The refusals are the feature. A strikethrough that cannot be traced to a
 * recorded price is a marketing number, and the roadmap's rule for this card is
 * "never show a percentage uBid cannot back".
 */
export const substantiateDiscount = async (
  knex: SqlRunner,
  price_id: string,
  current_minor: number,
  window_start: Date | string
): Promise<Substantiation> => {
  const { rows: counts } = await knex.raw(
    `SELECT count(*)::int AS recorded,
            count(*) FILTER (WHERE change_type <> 'BASELINE')::int AS observed
       FROM ubid_price_history
      WHERE price_id = :p AND observed_at >= :since AND amount_minor IS NOT NULL`,
    { p: price_id, since: window_start }
  )
  if (Number(counts[0].recorded) === 0) {
    throw new UnsubstantiatedClaim(
      `no price recorded for ${price_id} since ${new Date(window_start).toISOString()}`
    )
  }
  if (Number(counts[0].observed) === 0) {
    throw new UnsubstantiatedClaim(
      `only a BASELINE exists for ${price_id}; no observed price change to back a discount`
    )
  }

  const reference = await referencePriceFor(knex, price_id, current_minor, window_start)
  if (!reference) {
    throw new UnsubstantiatedClaim(
      `no observed price above the current price (${current_minor}) for ${price_id} in the window — there is no discount`
    )
  }

  const was = reference.amount_minor
  // Rounded down: overstating a discount by a rounding step is the error that
  // matters to a buyer, and to a regulator.
  //
  // Multiply BEFORE dividing. `((was - now) / was) * 100` divides first, so the
  // quotient is a binary float that lands a hair under an exact percentage —
  // 29 arrives as 28.999999999999996 — and the floor then takes a whole point
  // off. Scaling the integer numerator first keeps the value exact for every
  // amount below 2^53/100, so the floor only ever removes a real fraction.
  const discount_pct = Math.floor(((was - current_minor) * 100) / was)
  // A cut too small to round to one percent is not a sale. Serving it as
  // "was ₱2,000, −0%" puts a strikethrough on the screen that claims nothing,
  // which is the same lie in a smaller font.
  if (discount_pct <= 0) {
    throw new UnsubstantiatedClaim(
      `the drop from ${was} to ${current_minor} rounds down to ${discount_pct}% — there is no discount worth claiming`
    )
  }

  return {
    was_minor: was,
    now_minor: current_minor,
    discount_pct,
    window_start: new Date(window_start),
    observed_at: reference.observed_at,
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
