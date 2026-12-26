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
 *   * EVERY PRIZE IS DELIVERABLE. `assertPrizesDeliverable` refuses a wheel
 *     holding a prize shape this code cannot honour, so a prize that pays
 *     nothing cannot be added to the table and quietly shown to a winner.
 *   * THE AMOUNT SHOWN IS THE AMOUNT GRANTED. `credited_minor` is read from the
 *     ledger entry keyed `spin:<spin_id>`, never from the prize table, which is
 *     editable after the fact. See `settleSpin` and `creditedForSpin`.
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
  /**
   * The prize AS IT STOOD WHEN THE SPIN WAS TAKEN, read from the spin's
   * `odds_snapshot`, not from the live prize row. See `prizeAsSpun`.
   */
  prize: Prize
  roll_ppm: number
  /** True when this spin had already happened; the prize is the original one. */
  replayed: boolean
  /**
   * What the LEDGER actually granted for this spin, never what the prize table
   * currently says it is worth. `null` means no ledger entry exists for the
   * spin — either the prize paid nothing, or a grant has not landed yet.
   */
  credited_minor: number | null
}

/**
 * One entry of a spin's `odds_snapshot`: the prize as it was at the moment of
 * the roll. Older snapshots carry only `id`, `label` and `weight_ppm`, so every
 * field added since is optional and falls back to the live row.
 */
interface SnapshotPrize {
  id?: unknown
  label?: unknown
  weight_ppm?: unknown
  prize_type?: unknown
  credit_minor?: unknown
  currency_code?: unknown
  promotion_code?: unknown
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
 * Refuse a wheel holding a prize this code cannot actually deliver.
 *
 * ⛔ A COUPON prize is the one undeliverable shape today. Nothing on the spin
 * path issues a coupon: `couponForSpin` in `lib/ubid-coupons/prizes.ts` exists
 * but is called from nowhere, and the routes report `promotion_code` as the
 * prize row holds it, which is a template name and not a code a buyer can
 * redeem. A winner would be shown "20% off" and handed nothing.
 *
 * The prize table itself will accept such a row: `ubid_ep_payout_ck` only
 * insists a COUPON names SOME promotion_code, and the odds trigger only guards
 * weight_ppm. So the trap is armed by one INSERT and nothing downstream
 * notices. This check is what stops it being armed — the wheel refuses to
 * publish or spin at all rather than paying one winner in fiction.
 *
 * When issuance is wired up, delete this and let the spin route call
 * `couponForSpin`; do not weaken it to a warning.
 */
export const assertPrizesDeliverable = (prizes: Prize[]): void => {
  const coupon = prizes.find((p) => p.prize_type === "COUPON")
  if (coupon) {
    throw new RewardRejected(
      `prize "${coupon.label}" is a COUPON, and nothing on the spin path can issue a ` +
        `coupon code — a winner would be told they won a discount that does not exist. ` +
        `Remove the prize, or wire couponForSpin into the spin route first.`
    )
  }
}

/**
 * The single gate for showing or spinning a wheel: the odds must add up AND
 * every prize must be deliverable. Both surfaces call this one function so a
 * new check cannot be added to one path and forgotten on the other.
 */
export const assertWheelUsable = (prizes: Prize[]): void => {
  assertOddsPublishable(prizes)
  assertPrizesDeliverable(prizes)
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
  assertWheelUsable(prizes)

  const existing = await spinFor(knex, args.customer_id, args.wheel_key, args.period_key)
  if (existing) {
    // 🔑 THE REPLAY RE-ATTEMPTS THE GRANT. The spin row and the ledger entry
    // are two statements with no transaction around them, so a failure between
    // them leaves a committed spin with nothing granted. Returning `existing`
    // here without settling is what made the buyer be told about a credit that
    // did not exist: there is no reconciliation job, so this retry is the only
    // thing that ever repairs it. `grant` is idempotent on `spin:<spin_id>`,
    // so re-attempting cannot pay twice.
    return {
      ...existing,
      credited_minor: await settleSpin(knex, {
        customer_id: args.customer_id,
        spin_id: existing.spin_id,
        prize: existing.prize,
      }),
      replayed: true,
    }
  }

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
      // The whole prize, not just its weight. The prize table is editable —
      // only weight_ppm is trigger-guarded — so without the amount, the label
      // and the type recorded here, "what the buyer was actually shown" is
      // unrecoverable after an edit.
      odds: JSON.stringify(
        prizes.map((x) => ({
          id: x.id,
          label: x.label,
          weight_ppm: x.weight_ppm,
          prize_type: x.prize_type,
          credit_minor: x.credit_minor,
          currency_code: x.currency_code,
          promotion_code: x.promotion_code,
        }))
      ),
      dev: args.device_hash ?? null,
      ip: args.ip_hash ?? null,
    }
  )

  if (rows.length === 0) {
    // Lost the race against a concurrent spin. The first one stands — and is
    // settled here too, since the winner of the race may still be mid-grant.
    const won = await spinFor(knex, args.customer_id, args.wheel_key, args.period_key)
    if (!won) throw new RewardRejected("the spin was consumed but cannot be read back")
    return {
      ...won,
      credited_minor: await settleSpin(knex, {
        customer_id: args.customer_id,
        spin_id: won.spin_id,
        prize: won.prize,
      }),
      replayed: true,
    }
  }

  return {
    spin_id,
    prize,
    roll_ppm,
    replayed: false,
    credited_minor: await settleSpin(knex, {
      customer_id: args.customer_id,
      spin_id,
      prize,
    }),
  }
}

/**
 * Pay what the spin won, and report what the LEDGER holds afterwards.
 *
 * ⛔ The returned amount is read back from the ledger rather than echoed from
 * the prize. "₱X has been added to your uBid credit" is a claim about a ledger
 * row, so it is answered by reading that row and nothing else. If the grant did
 * not land, this returns null and the buyer is told nothing was credited —
 * which is true — instead of an amount copied out of the prize table.
 *
 * Safe to call on a spin that was already settled: `grant` collides on
 * `idempotency_key` and reports the existing entry.
 */
const settleSpin = async (
  knex: SqlRunner,
  args: { customer_id: string; spin_id: string; prize: Prize }
): Promise<number | null> => {
  const prize = args.prize
  if (prize.prize_type === "CREDIT" && prize.credit_minor && prize.currency_code) {
    await grant(knex, {
      customer_id: args.customer_id,
      amount_minor: prize.credit_minor,
      currency_code: prize.currency_code,
      entry_type: "SPIN_REWARD",
      idempotency_key: `spin:${args.spin_id}`,
      reason: prize.label,
      ref_type: "spin",
      ref_id: args.spin_id,
    })
  }
  return creditedForSpin(knex, args.spin_id)
}

/**
 * Pay a spin that was recorded but never credited, and report what the ledger
 * holds afterwards.
 *
 * The spin INSERT and the grant are separate statements with no transaction
 * around them, so a failure between them leaves a won prize unpaid. There is
 * no reconciliation job, and the retry inside the POST path is unreachable in
 * practice: once a spin exists the storefront never offers the button again,
 * because it is gated on `can_spin`. Without this, an unpaid spin stays unpaid
 * for good and nobody finds out.
 *
 * So the repair runs where the customer actually goes — the page that shows
 * them the prize. It is a write on a read path, deliberately and narrowly:
 *
 *   - it can only pay a spin that is already recorded; it never creates one,
 *   - paying twice is impossible, because `grant` keys on `spin:<id>` and the
 *     UNIQUE index refuses the second,
 *   - a prize that pays nothing is left alone, so a missing ledger row is
 *     never mistaken for a debt.
 *
 * Returns the ledger amount, or null when nothing was or should be credited.
 */
export const settleRecordedSpin = async (
  knex: SqlRunner,
  args: { customer_id: string; spin_id: string; prize: Prize }
): Promise<number | null> => settleSpin(knex, args)

/**
 * What the ledger granted for a spin, by the key the grant was written under.
 * The ONE source for any amount shown to a buyer. `null` is "no entry", which
 * is distinct from "an entry of zero" — the ledger refuses zero rows outright.
 */
export const creditedForSpin = async (
  knex: SqlRunner,
  spin_id: string
): Promise<number | null> => {
  const { rows } = await knex.raw(
    `SELECT amount_minor FROM ubid_engagement_ledger_entry
      WHERE idempotency_key = :k`,
    { k: `spin:${spin_id}` }
  )
  const row = rows[0]
  return row ? Number(row.amount_minor) : null
}

const snapshotEntry = (snapshot: unknown, prize_id: string): SnapshotPrize | null => {
  let parsed: unknown = snapshot
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return null
    }
  }
  if (!Array.isArray(parsed)) return null
  const hit = parsed.find(
    (e) => e && typeof e === "object" && String((e as SnapshotPrize).id) === prize_id
  )
  return (hit as SnapshotPrize) ?? null
}

/**
 * The prize AS IT STOOD WHEN THE SPIN WAS TAKEN.
 *
 * ⛔ The decision, stated so nobody has to guess at it later: when a prize's
 * label, amount or type is edited after a spin, the buyer is shown the OLD
 * values — the ones they were actually shown when they spun — read from the
 * spin's `odds_snapshot`. The current prize row describes a prize nobody won.
 * Showing today's "PHP 9,999 credit" against a spin that paid ₱5 would be a
 * claim about that buyer's spin which never happened.
 *
 * The live row is the fallback only for fields a snapshot predating this code
 * does not carry. A snapshot can never be edited: the spin table is append-only
 * by trigger, which the prize table is not.
 */
const prizeAsSpun = (row: Record<string, unknown>): Prize => {
  const live: Prize = {
    id: String(row.prize_id),
    wheel_key: String(row.wheel_key),
    label: String(row.label),
    weight_ppm: Number(row.weight_ppm),
    prize_type: String(row.prize_type) as Prize["prize_type"],
    credit_minor: row.credit_minor === null ? null : Number(row.credit_minor),
    currency_code: row.currency_code === null ? null : String(row.currency_code),
    promotion_code: row.promotion_code === null ? null : String(row.promotion_code),
  }
  const snap = snapshotEntry(row.odds_snapshot, live.id)
  if (!snap) return live

  return {
    ...live,
    label: snap.label === undefined ? live.label : String(snap.label),
    weight_ppm:
      snap.weight_ppm === undefined ? live.weight_ppm : Number(snap.weight_ppm),
    prize_type:
      snap.prize_type === undefined
        ? live.prize_type
        : (String(snap.prize_type) as Prize["prize_type"]),
    credit_minor:
      snap.credit_minor === undefined
        ? live.credit_minor
        : snap.credit_minor === null
          ? null
          : Number(snap.credit_minor),
    currency_code:
      snap.currency_code === undefined
        ? live.currency_code
        : snap.currency_code === null
          ? null
          : String(snap.currency_code),
    promotion_code:
      snap.promotion_code === undefined
        ? live.promotion_code
        : snap.promotion_code === null
          ? null
          : String(snap.promotion_code),
  }
}

/**
 * The spin this account already took, if any. Read-only: it never grants.
 *
 * Exported so `GET /store/ubid/wheel` reports exactly what the POST route does.
 * It used to run its own join against the prize table, which is how the GET and
 * the POST came to disagree about the amount after an edit.
 */
export const spinFor = async (
  knex: SqlRunner,
  customer_id: string,
  wheel_key: string,
  period_key: string
): Promise<SpinResult | null> => {
  const { rows } = await knex.raw(
    `SELECT s.id, s.roll_ppm, s.prize_id, s.odds_snapshot,
            p.wheel_key, p.label, p.weight_ppm, p.prize_type, p.credit_minor,
            p.currency_code, p.promotion_code
       FROM ubid_engagement_spin s
       JOIN ubid_engagement_prize p ON p.id = s.prize_id
      WHERE s.customer_id = :c AND s.wheel_key = :w AND s.period_key = :p`,
    { c: customer_id, w: wheel_key, p: period_key }
  )
  const row = rows[0]
  if (!row) return null
  const spin_id = String(row.id)
  return {
    spin_id,
    roll_ppm: Number(row.roll_ppm),
    replayed: true,
    credited_minor: await creditedForSpin(knex, spin_id),
    prize: prizeAsSpun(row),
  }
}
