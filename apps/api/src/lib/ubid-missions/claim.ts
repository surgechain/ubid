import crypto from "crypto"

import { configInt, flagFor } from "../ubid-engagement/flags"
import type { FlagState } from "../ubid-engagement/flags"
import { grant } from "../ubid-engagement/ledger"

import { missionByKey } from "./catalog"
import { MissionRejected } from "./errors"
import { countProgress } from "./progress"
import { dayKeyFor } from "./period"
import type {
  ClaimResult,
  DailyCapState,
  MissionDefinition,
  SqlRunner,
} from "./types"

/**
 * Claiming a mission.
 *
 * The order of operations here is the whole design, so it is worth stating:
 *
 *   1. The flag is read. Off means nothing happens — no count, no claim, no
 *      payment, and an answer indistinguishable from "there are no missions".
 *   2. Progress is COUNTED FROM REAL ROWS, here, on the server. The caller
 *      supplies a mission key and nothing else; there is no parameter through
 *      which a client could assert it finished anything.
 *   3. The claim row and the day's cap total are written by ONE statement, so
 *      the cap is enforced by a constraint under a row lock rather than by a
 *      check that reads a stale snapshot. A claim that would break the cap
 *      aborts that statement entirely — no claim row, no payment.
 *   4. Only then is the ledger credited, under a key derived from the claim's
 *      identity.
 *
 * Why the payment comes LAST and is retried on replay: the ledger write is a
 * separate statement (the pooled connection this module is handed cannot be
 * trusted to hold a transaction across calls — a `BEGIN` on a knex pool may
 * land on a different connection than the statements that follow). So a crash
 * between step 3 and step 4 would leave a claim with no payment. The fix is
 * that a replayed claim RE-ATTEMPTS the grant under the same idempotency key:
 * if the payment is missing it lands now, and if it is already there it
 * collides harmlessly. The gap closes itself the next time anyone asks, and
 * `ubid_mission_claim.idempotency_key` makes the unpaid ones findable in SQL.
 */

/** Used when the flag carries no `daily_cap_minor`. Matches the migration. */
export const DEFAULT_DAILY_CAP_MINOR = 1000

export const MISSIONS_FLAG = "missions"

/**
 * 🔑 The idempotency key: mission:<customer>:<mission>:<period>.
 *
 * Unique per (customer, mission, period), which is exactly the grain the rules
 * require: the same mission cannot pay a customer twice inside one period,
 * because the second attempt collides on the ledger's UNIQUE(idempotency_key)
 * and on the claim table's unique index; and it CAN pay again tomorrow, because
 * tomorrow's period key is a different date.
 *
 * It is derived, not random: a retry of the same claim must reproduce the same
 * key without reading anything, which is what makes a replay collide instead of
 * paying twice. Nothing in it comes from the client except the mission key,
 * which is validated against the catalogue before it gets here.
 */
export const missionIdempotencyKey = (
  customer_id: string,
  mission_key: string,
  period_key: string
): string => `mission:${customer_id}:${mission_key}:${period_key}`

const newClaimId = () => `ubmis_${crypto.randomBytes(12).toString("hex")}`

const isCapViolation = (e: unknown): boolean => {
  const err = e as { code?: string; message?: string; constraint?: string }
  if (err?.constraint === "ubid_mdt_within_cap_ck") return true
  const message = String(err?.message ?? "")
  return (
    message.includes("ubid_mdt_within_cap_ck") ||
    (err?.code === "23514" && message.includes("ubid_mission_daily_total"))
  )
}

/** The day's cap as it stands. Fails closed: an unreadable day has nothing left. */
export const dailyCapState = async (
  knex: SqlRunner,
  args: { customer_id: string; currency_code: string; at?: Date; flag?: FlagState }
): Promise<DailyCapState> => {
  const at = args.at ?? new Date()
  const day_key = dayKeyFor(at)
  const flag = args.flag ?? (await flagFor(knex, MISSIONS_FLAG))
  const cap_minor = configInt(flag, "daily_cap_minor", DEFAULT_DAILY_CAP_MINOR)
  try {
    const { rows } = await knex.raw(
      `SELECT claimed_minor FROM ubid_mission_daily_total
        WHERE customer_id = :c AND day_key = :d AND currency_code = :cur`,
      { c: args.customer_id, d: day_key, cur: args.currency_code }
    )
    const claimed_minor = Number(rows[0]?.claimed_minor ?? 0)
    return {
      day_key,
      currency_code: args.currency_code,
      cap_minor,
      claimed_minor,
      remaining_minor: Math.max(0, cap_minor - claimed_minor),
    }
  } catch {
    return {
      day_key,
      currency_code: args.currency_code,
      cap_minor,
      claimed_minor: cap_minor,
      remaining_minor: 0,
    }
  }
}

const refusal = (
  definition: MissionDefinition | null,
  args: {
    mission_key: string
    period_key: string
    day_key: string
    refusal: ClaimResult["refusal"]
    progress_count?: number
  }
): ClaimResult => ({
  mission_key: args.mission_key,
  period_key: args.period_key,
  day_key: args.day_key,
  currency_code: definition?.currency_code ?? "php",
  reward_minor: 0,
  granted: false,
  replayed: false,
  refusal: args.refusal,
  progress_count: args.progress_count ?? 0,
  target_count: definition?.target_count ?? 0,
  idempotency_key: null,
  claim_id: null,
})

export const claimMission = async (
  knex: SqlRunner,
  args: { customer_id: string; mission_key: string; at?: Date }
): Promise<ClaimResult> => {
  if (!args.customer_id) {
    throw new MissionRejected("a claim needs an account")
  }
  if (!args.mission_key) {
    throw new MissionRejected("a claim needs a mission")
  }
  const at = args.at ?? new Date()
  const day_key = dayKeyFor(at)

  // 1. The flag. Read before anything is counted, so a switched-off feature
  //    costs one primary-key lookup and touches no event, order or ledger row.
  const flag = await flagFor(knex, MISSIONS_FLAG)
  if (!flag.enabled) {
    return refusal(null, {
      mission_key: args.mission_key,
      period_key: day_key,
      day_key,
      refusal: "FEATURE_OFF",
    })
  }

  const definition = await missionByKey(knex, args.mission_key)
  if (!definition) {
    return refusal(null, {
      mission_key: args.mission_key,
      period_key: day_key,
      day_key,
      refusal: "UNKNOWN_MISSION",
    })
  }

  // 2. Progress, counted here from real rows. Note what is NOT in this call:
  //    anything the caller said about what they did.
  const counted = await countProgress(knex, definition, {
    customer_id: args.customer_id,
    at,
  })
  const period_key = counted.period_key
  const idempotency_key = missionIdempotencyKey(
    args.customer_id,
    definition.key,
    period_key
  )

  if (!counted.measurable) {
    return refusal(definition, {
      mission_key: definition.key,
      period_key,
      day_key,
      refusal: "PROGRESS_UNAVAILABLE",
    })
  }
  if (!counted.complete) {
    return refusal(definition, {
      mission_key: definition.key,
      period_key,
      day_key,
      refusal: "INCOMPLETE",
      progress_count: counted.progress_count,
    })
  }

  const cap_minor = configInt(flag, "daily_cap_minor", DEFAULT_DAILY_CAP_MINOR)

  // 3. 🔑 The claim and the day's total, in ONE statement.
  //
  //    The claim is inserted first; the total is incremented only from the row
  //    the insert actually produced, so a replay (zero rows) spends none of the
  //    cap. The upsert's DO UPDATE takes the total row's lock, which is what
  //    serialises simultaneous claimers, and `ubid_mdt_within_cap_ck` is
  //    evaluated after the increment — so the claim that would break the cap
  //    fails the statement and leaves nothing behind.
  const claim_id = newClaimId()
  let inserted: { claim_id: string | null } = { claim_id: null }
  try {
    const { rows } = await knex.raw(
      `WITH claimed AS (
         INSERT INTO ubid_mission_claim
           (id, customer_id, mission_key, period_key, day_key, reward_minor,
            currency_code, progress_count, idempotency_key)
         VALUES (:id, :c, :m, :p, CAST(:day AS date), :amt, :cur, :prog, :key)
         ON CONFLICT (customer_id, mission_key, period_key) DO NOTHING
         RETURNING id, day_key, currency_code, reward_minor
       ),
       capped AS (
         INSERT INTO ubid_mission_daily_total AS t
           (customer_id, day_key, currency_code, cap_minor, claimed_minor)
         SELECT :c, claimed.day_key, claimed.currency_code, :cap, claimed.reward_minor
           FROM claimed
         ON CONFLICT (customer_id, day_key, currency_code) DO UPDATE
            SET claimed_minor = t.claimed_minor + EXCLUDED.claimed_minor,
                cap_minor     = EXCLUDED.cap_minor,
                updated_at    = now()
         RETURNING claimed_minor
       )
       SELECT (SELECT id FROM claimed) AS claim_id,
              (SELECT claimed_minor FROM capped) AS claimed_minor`,
      {
        id: claim_id,
        c: args.customer_id,
        m: definition.key,
        p: period_key,
        day: day_key,
        amt: definition.reward_minor,
        cur: definition.currency_code,
        prog: counted.progress_count,
        key: idempotency_key,
        // The statement references :cap and the binds omitted it, so cap_minor
        // arrived as NULL and every claim violated the NOT NULL constraint.
        cap: cap_minor,
      }
    )
    inserted = { claim_id: rows[0]?.claim_id ? String(rows[0].claim_id) : null }
  } catch (e) {
    if (isCapViolation(e)) {
      // The day is full. The claim row went down with the statement, so the
      // mission stays unclaimed and is claimable again tomorrow.
      return refusal(definition, {
        mission_key: definition.key,
        period_key,
        day_key,
        refusal: "DAILY_CAP_REACHED",
        progress_count: counted.progress_count,
      })
    }
    throw e
  }

  const replayed = inserted.claim_id === null
  const existing = replayed
    ? await claimFor(knex, args.customer_id, definition.key, period_key)
    : null

  // 4. The payment, under the derived key. Attempted on a replay too: see the
  //    note at the top of this file — this is what closes the gap between the
  //    claim and its credit, and the key makes a second payment impossible.
  const payment = await grant(knex, {
    customer_id: args.customer_id,
    amount_minor: definition.reward_minor,
    currency_code: definition.currency_code,
    entry_type: "MISSION_REWARD",
    idempotency_key,
    reason: definition.title,
    ref_type: "mission_claim",
    ref_id: existing?.id ?? inserted.claim_id,
  })

  return {
    mission_key: definition.key,
    period_key,
    day_key,
    currency_code: definition.currency_code,
    // A replay pays nothing new; saying it paid again is how a balance and a
    // receipt start disagreeing.
    reward_minor: payment.duplicate ? 0 : definition.reward_minor,
    granted: !payment.duplicate,
    replayed,
    refusal: null,
    progress_count: counted.progress_count,
    target_count: definition.target_count,
    idempotency_key,
    claim_id: existing?.id ?? inserted.claim_id,
  }
}

const claimFor = async (
  knex: SqlRunner,
  customer_id: string,
  mission_key: string,
  period_key: string
): Promise<{ id: string } | null> => {
  const { rows } = await knex.raw(
    `SELECT id FROM ubid_mission_claim
      WHERE customer_id = :c AND mission_key = :m AND period_key = :p`,
    { c: customer_id, m: mission_key, p: period_key }
  )
  return rows[0] ? { id: String(rows[0].id) } : null
}
