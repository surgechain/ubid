import crypto from "crypto"

import { RewardRejected } from "./errors"
import { grant } from "./ledger"
import type { SqlRunner } from "./types"

/**
 * The welcome wheel.
 *
 * Four properties the build plan requires, and where each is enforced:
 *
 *   * THE SERVER DECIDES. The roll is generated here with a CSPRNG and the
 *     outcome is resolved here. The client posts nothing that influences it and
 *     receives only the result.
 *   * THE ODDS ARE PUBLISHED. `oddsFor` returns the same table the resolver
 *     uses, so the "how it works" line cannot drift from the real weights, and
 *     the DDL refuses a wheel whose published odds do not total exactly 100%.
 *   * ONE SPIN PER ACCOUNT PER PERIOD, by unique index.
 *   * NO PURCHASE IS REQUIRED. Nothing in this module reads an order, a cart or
 *     a payment. A spin cannot be bought because there is nowhere to say so.
 */

export const PPM = 1_000_000

export interface Prize {
  id: string
  wheel_key: string
  label: string
  weight_ppm: number
  prize_type: "CREDIT" | "COUPON" | "NOTHING"
  credit_minor: number | null
  currency_code: string | null
  promotion_code: string | null
}

export interface PublishedOdds {
  label: string
  /** Shown to the buyer, e.g. 12.5 for 125,000 ppm. */
  chance_percent: number
  prize_type: Prize["prize_type"]
}

export interface SpinResult {
  spin_id: string
  prize: Prize
  roll_ppm: number
  /** True when this spin had already happened; the prize is the original one. */
  replayed: boolean
  credited_minor: number | null
}

export const prizesFor = async (
  knex: SqlRunner,
  wheel_key: string
): Promise<Prize[]> => {
  const { rows } = await knex.raw(
    `SELECT id, wheel_key, label, weight_ppm, prize_type, credit_minor,
            currency_code, promotion_code
       FROM ubid_engagement_prize
      WHERE wheel_key = :w
      ORDER BY weight_ppm DESC, id ASC`,
    { w: wheel_key }
  )
  return rows.map((r) => ({
    id: String(r.id),
    wheel_key: String(r.wheel_key),
    label: String(r.label),
    weight_ppm: Number(r.weight_ppm),
    prize_type: String(r.prize_type) as Prize["prize_type"],
    credit_minor: r.credit_minor === null ? null : Number(r.credit_minor),
    currency_code: r.currency_code === null ? null : String(r.currency_code),
    promotion_code: r.promotion_code === null ? null : String(r.promotion_code),
  }))
}

/**
 * The odds, exactly as the resolver will use them.
 *
 * This is the published table. It is derived from the same rows, so a wheel
 * cannot advertise one set of chances and roll against another.
 */
export const oddsFor = async (
  knex: SqlRunner,
  wheel_key: string
): Promise<PublishedOdds[]> => {
  const prizes = await prizesFor(knex, wheel_key)
  return prizes.map((p) => ({
    label: p.label,
    chance_percent: (p.weight_ppm * 100) / PPM,
    prize_type: p.prize_type,
  }))
}

/** Refuse a wheel whose odds do not total 100%, before anyone can spin it. */
export const assertOddsPublishable = (prizes: Prize[]): void => {
  if (prizes.length === 0) {
    throw new RewardRejected("the wheel has no prizes")
  }
  const total = prizes.reduce((sum, p) => sum + p.weight_ppm, 0)
  if (total !== PPM) {
    throw new RewardRejected(
      `published odds total ${total} ppm, not ${PPM} — they must sum to exactly 100%`
    )
  }
}

/**
 * Pick a prize from a roll. Pure, so the selection itself is testable without
 * a database and without randomness.
 *
 * Prizes are walked in the stored order and the first whose cumulative weight
 * exceeds the roll wins. Deterministic for a given roll, which is what makes an
 * outcome auditable afterwards.
 */
export const prizeForRoll = (prizes: Prize[], roll_ppm: number): Prize => {
  assertOddsPublishable(prizes)
  if (!Number.isInteger(roll_ppm) || roll_ppm < 0 || roll_ppm >= PPM) {
    throw new RewardRejected(`roll must be an integer in [0, ${PPM}), got ${roll_ppm}`)
  }
  let cumulative = 0
  for (const prize of prizes) {
    cumulative += prize.weight_ppm
    if (roll_ppm < cumulative) return prize
  }
  // Unreachable while the odds total PPM, which assertOddsPublishable proved.
  throw new RewardRejected("no prize matched the roll")
}

/**
 * A uniform roll in [0, PPM) with no modulo bias.
 *
 * `randomInt` is rejection-sampled by Node, so the small bias that `% PPM`
 * would introduce is absent. On a prize wheel that bias would quietly favour
 * whichever prize sits at the start of the table.
 */
export const roll = (): number => crypto.randomInt(0, PPM)

export const spin = async (
  knex: SqlRunner,
  args: {
    customer_id: string
    wheel_key: string
    period_key: string
    device_hash?: string | null
    ip_hash?: string | null
    /** Injected only by tests; production always uses the CSPRNG. */
    rollValue?: number
  }
): Promise<SpinResult> => {
  if (!args.customer_id) throw new RewardRejected("a spin needs an account")
  if (!args.period_key) throw new RewardRejected("a spin needs a period")

  const prizes = await prizesFor(knex, args.wheel_key)
  assertOddsPublishable(prizes)

  const existing = await spinFor(knex, args.customer_id, args.wheel_key, args.period_key)
  if (existing) return { ...existing, replayed: true }

  const roll_ppm = args.rollValue ?? roll()
  const prize = prizeForRoll(prizes, roll_ppm)
  const spin_id = `ubspin_${crypto.randomBytes(12).toString("hex")}`

  const { rows } = await knex.raw(
    `INSERT INTO ubid_engagement_spin
       (id, customer_id, wheel_key, period_key, prize_id, roll_ppm, odds_snapshot,
        device_hash, ip_hash)
     VALUES (:id, :c, :w, :p, :prize, :roll, CAST(:odds AS jsonb), :dev, :ip)
     ON CONFLICT (customer_id, wheel_key, period_key) DO NOTHING
     RETURNING id`,
    {
      id: spin_id,
      c: args.customer_id,
      w: args.wheel_key,
      p: args.period_key,
      prize: prize.id,
      roll: roll_ppm,
      odds: JSON.stringify(
        prizes.map((x) => ({ id: x.id, label: x.label, weight_ppm: x.weight_ppm }))
      ),
      dev: args.device_hash ?? null,
      ip: args.ip_hash ?? null,
    }
  )

  if (rows.length === 0) {
    // Lost the race against a concurrent spin. The first one stands.
    const won = await spinFor(knex, args.customer_id, args.wheel_key, args.period_key)
    if (!won) throw new RewardRejected("the spin was consumed but cannot be read back")
    return { ...won, replayed: true }
  }

  let credited: number | null = null
  if (prize.prize_type === "CREDIT" && prize.credit_minor && prize.currency_code) {
    // Keyed to the spin, so a retry of the grant cannot pay a second time.
    await grant(knex, {
      customer_id: args.customer_id,
      amount_minor: prize.credit_minor,
      currency_code: prize.currency_code,
      entry_type: "SPIN_REWARD",
      idempotency_key: `spin:${spin_id}`,
      reason: prize.label,
      ref_type: "spin",
      ref_id: spin_id,
    })
    credited = prize.credit_minor
  }

  return { spin_id, prize, roll_ppm, replayed: false, credited_minor: credited }
}

const spinFor = async (
  knex: SqlRunner,
  customer_id: string,
  wheel_key: string,
  period_key: string
): Promise<SpinResult | null> => {
  const { rows } = await knex.raw(
    `SELECT s.id, s.roll_ppm, s.prize_id,
            p.wheel_key, p.label, p.weight_ppm, p.prize_type, p.credit_minor,
            p.currency_code, p.promotion_code
       FROM ubid_engagement_spin s
       JOIN ubid_engagement_prize p ON p.id = s.prize_id
      WHERE s.customer_id = :c AND s.wheel_key = :w AND s.period_key = :p`,
    { c: customer_id, w: wheel_key, p: period_key }
  )
  const row = rows[0]
  if (!row) return null
  return {
    spin_id: String(row.id),
    roll_ppm: Number(row.roll_ppm),
    replayed: true,
    credited_minor: row.credit_minor === null ? null : Number(row.credit_minor),
    prize: {
      id: String(row.prize_id),
      wheel_key: String(row.wheel_key),
      label: String(row.label),
      weight_ppm: Number(row.weight_ppm),
      prize_type: String(row.prize_type) as Prize["prize_type"],
      credit_minor: row.credit_minor === null ? null : Number(row.credit_minor),
      currency_code: row.currency_code === null ? null : String(row.currency_code),
      promotion_code: row.promotion_code === null ? null : String(row.promotion_code),
    },
  }
}
