import crypto from "crypto"

import { RewardRejected } from "./errors"
import { grant } from "./ledger"
import type { SqlRunner } from "./types"

/**
 * The daily check-in streak.
 *
 * The streak day is DERIVED by the server from the previous check-in, never
 * supplied by the client — a client-supplied day is simply a request to be paid
 * day 7 every time.
 *
 * A day is a calendar date in the market's timezone, not a 24-hour window from
 * the last check-in. A rolling window would let the qualifying moment drift
 * later every day until it fell off the end, which reads as the streak being
 * taken away for no reason.
 */

/** Day 1..7 rewards in centavos. Growing, and flat after day 7. */
export const STREAK_REWARDS_MINOR = [0, 100, 200, 300, 500, 800, 1200, 2000] as const

/** The Philippines does not observe DST, so a fixed offset is exact here. */
const PH_UTC_OFFSET_HOURS = 8

export const dayKeyFor = (at: Date, offsetHours = PH_UTC_OFFSET_HOURS): string => {
  const shifted = new Date(at.getTime() + offsetHours * 3600_000)
  return shifted.toISOString().slice(0, 10)
}

const previousDayKey = (dayKey: string): string => {
  const d = new Date(`${dayKey}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
}

export interface CheckinResult {
  streak_day: number
  reward_minor: number
  day_key: string
  /** True when the customer had already checked in today; nothing was paid again. */
  already_checked_in: boolean
}

export const checkIn = async (
  knex: SqlRunner,
  args: { customer_id: string; currency_code: string; at?: Date }
): Promise<CheckinResult> => {
  if (!args.customer_id) throw new RewardRejected("a check-in needs an account")
  const at = args.at ?? new Date()
  const day_key = dayKeyFor(at)

  const existing = await checkinOn(knex, args.customer_id, day_key)
  if (existing !== null) {
    return {
      streak_day: existing,
      reward_minor: STREAK_REWARDS_MINOR[Math.min(existing, 7)],
      day_key,
      already_checked_in: true,
    }
  }

  // The streak continues only from YESTERDAY. Any other gap starts at day 1 —
  // that is what "resets on a missed day" means, and it is decided here from
  // the record rather than from anything the caller sends.
  const yesterday = await checkinOn(knex, args.customer_id, previousDayKey(day_key))
  const streak_day = yesterday === null ? 1 : Math.min(yesterday + 1, 7)
  const reward_minor = STREAK_REWARDS_MINOR[streak_day]

  const id = `ubchk_${crypto.randomBytes(12).toString("hex")}`
  const { rows } = await knex.raw(
    `INSERT INTO ubid_engagement_checkin (id, customer_id, day_key, streak_day)
     VALUES (:id, :c, :d, :s)
     ON CONFLICT (customer_id, day_key) DO NOTHING
     RETURNING streak_day`,
    { id, c: args.customer_id, d: day_key, s: streak_day }
  )

  if (rows.length === 0) {
    // A concurrent check-in won. Report theirs; do not pay twice.
    const won = await checkinOn(knex, args.customer_id, day_key)
    return {
      streak_day: won ?? streak_day,
      reward_minor: STREAK_REWARDS_MINOR[Math.min(won ?? streak_day, 7)],
      day_key,
      already_checked_in: true,
    }
  }

  if (reward_minor > 0) {
    // Keyed to the customer and the DAY, so a replay on the same day collides.
    await grant(knex, {
      customer_id: args.customer_id,
      amount_minor: reward_minor,
      currency_code: args.currency_code,
      entry_type: "CHECKIN_REWARD",
      idempotency_key: `checkin:${args.customer_id}:${day_key}`,
      reason: `check-in day ${streak_day}`,
      ref_type: "checkin",
      ref_id: id,
    })
  }

  return { streak_day, reward_minor, day_key, already_checked_in: false }
}

const checkinOn = async (
  knex: SqlRunner,
  customer_id: string,
  day_key: string
): Promise<number | null> => {
  const { rows } = await knex.raw(
    `SELECT streak_day FROM ubid_engagement_checkin
      WHERE customer_id = :c AND day_key = :d`,
    { c: customer_id, d: day_key }
  )
  return rows[0] ? Number(rows[0].streak_day) : null
}

/** The current streak, for display. Reads the record; computes nothing new. */
export const streakFor = async (
  knex: SqlRunner,
  customer_id: string,
  at: Date = new Date()
): Promise<{ streak_day: number; checked_in_today: boolean }> => {
  const today = dayKeyFor(at)
  const todayDay = await checkinOn(knex, customer_id, today)
  if (todayDay !== null) return { streak_day: todayDay, checked_in_today: true }
  const yesterdayDay = await checkinOn(knex, customer_id, previousDayKey(today))
  return { streak_day: yesterdayDay ?? 0, checked_in_today: false }
}
