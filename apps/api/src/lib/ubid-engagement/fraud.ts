import crypto from "crypto"

import { dayKeyFor } from "./checkin"
import { RewardRejected } from "./errors"
import { configInt, flagFor } from "./flags"
import type { SqlRunner } from "./types"
import { spin } from "./wheel"
import type { SpinResult } from "./wheel"

/**
 * The fraud guard for the reward mechanics.
 *
 * Four limits the build plan asks for, and where each one actually lives:
 *
 *   * ONE REWARD SET PER ACCOUNT — an `ACCOUNT`-scoped quota with a cap of 1,
 *     held for the life of the account. The wheel already has a unique index on
 *     (customer_id, wheel_key, period_key); this sits beside it so a reward set
 *     granted by some future path that is not the wheel is capped by the same
 *     rule rather than by a second copy of it.
 *   * DEVICE AND IP RATE LIMITS — `DEVICE` and `IP` quotas per calendar day.
 *   * NO STACKING BEYOND A CONFIGURED CAP — a `STACK` quota, per account per
 *     day, over every reward the guard is asked to reserve.
 *   * AN ADMIN KILL SWITCH PER FEATURE — `ubid_engagement_flag`, which fails
 *     closed: a flag that is off, missing, or unreadable denies.
 *
 * 🔑 THE CAP IS A DATABASE CONSTRAINT, NOT A CODE PATH. Every reservation goes
 * through `ubid_engagement_reserve_quotas`, which UPSERTs a counter row and
 * lets a CHECK constraint refuse the increment that would exceed the cap. The
 * UPSERT takes a row lock, so concurrent requests queue on the counter instead
 * of all reading the same stale count — which is exactly the race that
 * `SELECT count(*) … ; if (count < cap) INSERT …` loses. See the spec: the
 * naive version is run there as a control and it over-grants every time.
 *
 * 🔑 DEVICE AND IP ARE HASHED, NEVER STORED RAW, and hashed with a keyed HMAC
 * rather than a bare digest. A bare SHA-256 of an IPv4 address is reversible by
 * brute force in seconds — the whole space is 2^32 — so a bare digest of an
 * address is an address. These values exist to enforce a cap and for nothing
 * else, so without the server-side pepper the guard refuses rather than
 * recording something that could be turned back into a person.
 *
 * ⛔ NO PURCHASE IS REQUIRED TO SPIN. Nothing here reads an order, a cart, a
 * payment or a balance. The guard limits how often rewards may be taken; it has
 * no way to express "has bought something", and deliberately so.
 */

/** The scopes a reward reservation can be counted against. */
export type QuotaScope = "ACCOUNT" | "DEVICE" | "IP" | "STACK"

export interface QuotaRequest {
  scope: QuotaScope
  /**
   * The thing being counted. For ACCOUNT and STACK this is the customer id; for
   * DEVICE and IP it is a PEPPERED HMAC of the device token or address, never
   * the value itself.
   */
  subject: string
  /** The bucket the cap applies to, e.g. a PH calendar day or a reward set. */
  window_key: string
  cap: number
}

export interface QuotaReservation {
  scope: QuotaScope
  used: number
  cap: number
}

export interface QuotaDecision {
  allowed: boolean
  /** The scope that refused, when one did. */
  refused_scope: QuotaScope | null
  refused_cap: number | null
  refused_used: number | null
  /** What was actually counted. Empty when the set was refused: see below. */
  reserved: QuotaReservation[]
}

export interface GuardDecision extends QuotaDecision {
  /** A single sentence a route can return. Never names the subject. */
  reason: string | null
}

export const GUARD_DEFAULTS = {
  /** Reward sets per account, for the lifetime of the account. */
  account_reward_sets: 1,
  device_rewards_per_day: 3,
  ip_rewards_per_day: 10,
  /** Rewards an account may stack in one day, across every mechanic. */
  stacked_rewards_per_day: 2,
} as const

const PEPPER_ENV = "UBID_ENGAGEMENT_HASH_PEPPER"

/**
 * Hash a device token or an IP address for the quota table.
 *
 * Keyed, so the stored value cannot be matched back to an address by hashing
 * the candidate space. Truncated to 128 bits, which is far more than enough to
 * keep two devices apart and leaves nothing extra lying around.
 *
 * Throws when no pepper is configured. The caller turns that into a denial, not
 * into a bare digest — storing a reversible hash of an address to enforce a
 * rate limit would cost a buyer their anonymity to save an attacker one spin.
 */
export const hashIdentifier = (
  value: string,
  pepper: string | undefined = process.env[PEPPER_ENV]
): string => {
  const subject = value.trim()
  if (!subject) {
    throw new RewardRejected("nothing to hash")
  }
  if (!pepper || pepper.length < 16) {
    throw new RewardRejected(
      `${PEPPER_ENV} must be set to at least 16 characters before device or IP limits can be enforced`
    )
  }
  return crypto
    .createHmac("sha256", pepper)
    .update(subject)
    .digest("hex")
    .slice(0, 32)
}

/** True when the environment can enforce device/IP limits at all. */
export const canHashIdentifiers = (
  pepper: string | undefined = process.env[PEPPER_ENV]
): boolean => typeof pepper === "string" && pepper.length >= 16

const DENIAL: Record<QuotaScope, string> = {
  ACCOUNT: "this account has already had its reward set",
  DEVICE: "this device has taken too many rewards today",
  IP: "too many rewards have been taken from this network today",
  STACK: "too many rewards stacked today",
}

/**
 * Reserve every quota in one guarded statement, or none of them.
 *
 * ALL OR NOTHING is the point. Reserving DEVICE, finding IP full and leaving the
 * device slot consumed would make a refused request cost the buyer a slot they
 * never used — so the SQL function wraps the whole set in one subtransaction and
 * rolls all of it back if any cap refuses. The caller gets one answer.
 *
 * The function also locks the counters in a deterministic order, so two
 * requests that share a device and an IP cannot deadlock by taking them in
 * opposite orders.
 */
export const reserveQuotas = async (
  knex: SqlRunner,
  requests: QuotaRequest[]
): Promise<QuotaDecision> => {
  if (requests.length === 0) {
    return { allowed: true, refused_scope: null, refused_cap: null, refused_used: null, reserved: [] }
  }
  for (const r of requests) {
    if (!r.subject) throw new RewardRejected(`a ${r.scope} quota needs a subject`)
    if (!r.window_key) throw new RewardRejected(`a ${r.scope} quota needs a window`)
    if (!Number.isSafeInteger(r.cap) || r.cap < 0) {
      throw new RewardRejected(`a ${r.scope} cap must be a non-negative integer, got ${String(r.cap)}`)
    }
  }

  const { rows } = await knex.raw(
    `SELECT allowed, refused_scope, refused_cap, refused_used, reserved
       FROM ubid_engagement_reserve_quotas(CAST(:req AS jsonb))`,
    {
      req: JSON.stringify(
        requests.map((r) => ({
          scope_type: r.scope,
          scope_hash: r.subject,
          window_key: r.window_key,
          cap: r.cap,
        }))
      ),
    }
  )

  const row = rows[0]
  if (!row) {
    // The guard could not answer. Fail closed: no answer is a denial.
    return {
      allowed: false,
      refused_scope: null,
      refused_cap: null,
      refused_used: null,
      reserved: [],
    }
  }

  const reserved = (Array.isArray(row.reserved) ? row.reserved : []) as Array<Record<string, unknown>>
  return {
    allowed: row.allowed === true,
    refused_scope: row.refused_scope === null ? null : (String(row.refused_scope) as QuotaScope),
    refused_cap: row.refused_cap === null ? null : Number(row.refused_cap),
    refused_used: row.refused_used === null ? null : Number(row.refused_used),
    reserved: reserved.map((x) => ({
      scope: String(x.scope) as QuotaScope,
      used: Number(x.used),
      cap: Number(x.cap),
    })),
  }
}

export interface GuardInput {
  customer_id: string
  /** Which reward set this account is drawing on, e.g. the wheel key. */
  reward_set: string
  /** Raw device token. Hashed here; never stored or logged as given. */
  device_token?: string | null
  /** Raw remote address. Hashed here; never stored or logged as given. */
  ip_address?: string | null
  at?: Date
}

/**
 * Decide whether an account may take a reward right now.
 *
 * Fails closed at every step: the flag is off, missing or unreadable; the
 * pepper is absent so a device cannot be counted; the quota function is not
 * installed. Each of those is a denial, because the alternative — granting
 * because a check could not run — is how a rate limit becomes decorative.
 */
export const guardReward = async (
  knex: SqlRunner,
  flag_key: string,
  input: GuardInput
): Promise<GuardDecision> => {
  const deny = (reason: string): GuardDecision => ({
    allowed: false,
    refused_scope: null,
    refused_cap: null,
    refused_used: null,
    reserved: [],
    reason,
  })

  if (!input.customer_id) throw new RewardRejected("a reward needs an account")
  if (!input.reward_set) throw new RewardRejected("a reward needs a reward set")

  // 🔑 THE KILL SWITCH. One flag per feature, read before anything else is
  // touched, and off unless a row says otherwise.
  const flag = await flagFor(knex, flag_key)
  if (!flag.enabled) {
    return deny(`${flag_key} is switched off`)
  }

  const at = input.at ?? new Date()
  const day = dayKeyFor(at)

  const requests: QuotaRequest[] = [
    {
      scope: "ACCOUNT",
      subject: input.customer_id,
      // No date in the key: one reward set per account is for the life of the
      // account, not per day.
      window_key: `set:${input.reward_set}`,
      cap: configInt(flag, "account_reward_sets", GUARD_DEFAULTS.account_reward_sets),
    },
    {
      scope: "STACK",
      subject: input.customer_id,
      window_key: `day:${day}`,
      cap: configInt(flag, "stacked_rewards_per_day", GUARD_DEFAULTS.stacked_rewards_per_day),
    },
  ]

  // A device or an address the caller could not establish is not treated as a
  // fresh one. If the surface is configured to rate-limit by device and the
  // request arrives without one, that request is refused: "unknown device"
  // must not be the cheapest device to be.
  const wantsDevice = configInt(flag, "device_rewards_per_day", GUARD_DEFAULTS.device_rewards_per_day) > 0
  const wantsIp = configInt(flag, "ip_rewards_per_day", GUARD_DEFAULTS.ip_rewards_per_day) > 0

  if (wantsDevice || wantsIp) {
    if (!canHashIdentifiers()) {
      return deny(
        `device and network limits cannot be enforced until ${PEPPER_ENV} is configured`
      )
    }
  }
  if (wantsDevice) {
    if (!input.device_token) return deny("this request carries no device")
    requests.push({
      scope: "DEVICE",
      subject: hashIdentifier(input.device_token),
      window_key: `day:${day}`,
      cap: configInt(flag, "device_rewards_per_day", GUARD_DEFAULTS.device_rewards_per_day),
    })
  }
  if (wantsIp) {
    if (!input.ip_address) return deny("this request carries no network address")
    requests.push({
      scope: "IP",
      subject: hashIdentifier(input.ip_address),
      window_key: `day:${day}`,
      cap: configInt(flag, "ip_rewards_per_day", GUARD_DEFAULTS.ip_rewards_per_day),
    })
  }

  let decision: QuotaDecision
  try {
    decision = await reserveQuotas(knex, requests)
  } catch {
    // The counter could not be written. Deny — an unenforceable cap is not a cap.
    return deny("the reward guard is unavailable")
  }

  return {
    ...decision,
    reason: decision.allowed
      ? null
      : decision.refused_scope
        ? DENIAL[decision.refused_scope]
        : "this reward was refused",
  }
}

/**
 * Release a reservation that produced nothing.
 *
 * Only for the case where the guard allowed a reward and the grant then failed
 * outright, so the slot was never spent. It is a decrement on the same locked
 * counter row, floored at zero by the same CHECK that caps it — there is no way
 * to drive a counter negative and buy extra slots with it.
 *
 * ⛔ NOT for a replayed spin. A replay returns the ORIGINAL prize and must keep
 * consuming the original slot; releasing there would hand an attacker one free
 * reservation per retry.
 */
export const releaseQuotas = async (
  knex: SqlRunner,
  reserved: Array<{ scope: QuotaScope; subject: string; window_key: string }>
): Promise<void> => {
  for (const r of reserved) {
    await knex.raw(
      `UPDATE ubid_engagement_reward_quota
          SET used_count = used_count - 1, updated_at = now()
        WHERE scope_type = :s AND scope_hash = :h AND window_key = :w
          AND used_count > 0`,
      { s: r.scope, h: r.subject, w: r.window_key }
    )
  }
}

export interface GuardedSpinResult {
  granted: boolean
  /** Null when the guard refused; the route returns `reason` instead. */
  spin: SpinResult | null
  decision: GuardDecision
}

/**
 * The wheel, behind the guard.
 *
 * Composed rather than built into `wheel.ts` on purpose: the wheel's job is to
 * decide an outcome honestly, and the guard's job is to decide whether an
 * outcome may be taken at all. Keeping them apart means the odds logic has no
 * branch in it that could ever depend on who is asking.
 *
 * The guard runs FIRST and the quota is reserved before the prize is resolved,
 * so a request that would exceed a cap never reaches the prize table.
 *
 * ⛔ The device token and the address are hashed inside the guard; the wheel is
 * handed only the hashes, and only so the spin row carries the same evidence
 * the cap was enforced on.
 */
export const guardedSpin = async (
  knex: SqlRunner,
  args: {
    customer_id: string
    wheel_key: string
    period_key: string
    device_token?: string | null
    ip_address?: string | null
    at?: Date
    /** Injected only by tests; production always uses the CSPRNG. */
    rollValue?: number
  }
): Promise<GuardedSpinResult> => {
  // A replay of a spin that already happened is not a new reward and must not
  // take a slot. The wheel returns the original prize for it; ask the wheel
  // before asking the guard.
  const already = await existingSpin(knex, args)
  if (already) {
    return {
      granted: true,
      spin: already,
      decision: {
        allowed: true,
        refused_scope: null,
        refused_cap: null,
        refused_used: null,
        reserved: [],
        reason: null,
      },
    }
  }

  // The reward set is the WHEEL, not the period: "one reward set per account"
  // is what the welcome wheel needs, and its period is `welcome`. A wheel that
  // is meant to come round again configures `account_reward_sets` to the number
  // of sets it intends to give, or calls `guardReward` with a per-period
  // reward_set of its own. It is a configured number either way, never a
  // hard-coded one.
  const decision = await guardReward(knex, "welcome_wheel", {
    customer_id: args.customer_id,
    reward_set: args.wheel_key,
    device_token: args.device_token ?? null,
    ip_address: args.ip_address ?? null,
    at: args.at,
  })
  if (!decision.allowed) {
    return { granted: false, spin: null, decision }
  }

  const result = await spin(knex, {
    customer_id: args.customer_id,
    wheel_key: args.wheel_key,
    period_key: args.period_key,
    device_hash: args.device_token ? hashIdentifier(args.device_token) : null,
    ip_hash: args.ip_address ? hashIdentifier(args.ip_address) : null,
    rollValue: args.rollValue,
  })

  return { granted: true, spin: result, decision }
}

const existingSpin = async (
  knex: SqlRunner,
  args: { customer_id: string; wheel_key: string; period_key: string }
): Promise<SpinResult | null> => {
  const { rows } = await knex.raw(
    `SELECT 1 FROM ubid_engagement_spin
      WHERE customer_id = :c AND wheel_key = :w AND period_key = :p`,
    { c: args.customer_id, w: args.wheel_key, p: args.period_key }
  )
  if (!rows[0]) return null
  // `spin` itself reads the original row back and reports it as a replay; this
  // only establishes that it will, without duplicating the read shape here.
  return spin(knex, {
    customer_id: args.customer_id,
    wheel_key: args.wheel_key,
    period_key: args.period_key,
  })
}

/** Current counters for one subject, for an admin screen. Reads only. */
export const quotaFor = async (
  knex: SqlRunner,
  scope: QuotaScope,
  subject: string,
  window_key: string
): Promise<{ used: number; cap: number } | null> => {
  const { rows } = await knex.raw(
    `SELECT used_count, cap FROM ubid_engagement_reward_quota
      WHERE scope_type = :s AND scope_hash = :h AND window_key = :w`,
    { s: scope, h: subject, w: window_key }
  )
  const row = rows[0]
  if (!row) return null
  return { used: Number(row.used_count), cap: Number(row.cap) }
}
