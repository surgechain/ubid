import crypto from "crypto"

import { flagFor } from "../ubid-engagement/flags"
import type { FlagState } from "../ubid-engagement/flags"
import type { SqlRunner } from "./types"

/**
 * A/B variants for engagement thresholds and reward sizes.
 *
 * The variants live where the plan says the config already lives: inside
 * `ubid_engagement_flag.config`, under an `experiment` key. No second place to
 * configure a feature, and a feature with no `experiment` key behaves exactly
 * as it does today.
 *
 *   {
 *     "threshold": 5,
 *     "experiment": {
 *       "key": "low_stock_threshold_v1",
 *       "variants": [
 *         { "name": "control", "weight_ppm": 500000, "config": { "threshold": 5 } },
 *         { "name": "tight",   "weight_ppm": 500000, "config": { "threshold": 3 } }
 *       ]
 *     }
 *   }
 *
 * 🔑 ASSIGNMENT IS DECIDED SERVER-SIDE AND IS NOT DERIVABLE BY A CLIENT.
 * The bucket is HMAC-SHA256(pepper, salt ‖ experiment_key ‖ customer_id):
 *
 *   * the PEPPER is a server environment variable, never in the database and
 *     never in a response;
 *   * the SALT is one random 32-byte value per experiment, stored in
 *     `ubid_analytics_experiment_secret`, which no route reads out;
 *   * the CUSTOMER ID is the only input a client knows.
 *
 * So a buyer who knows their own id — everyone — still cannot compute their
 * arm, and since no request parameter anywhere names a variant, they cannot ask
 * for one. A plain hash of the customer id would have failed both halves: it is
 * reproducible by anyone and therefore shoppable.
 *
 * 🔑 IT IS STABLE. The HMAC is deterministic, so the same customer buckets the
 * same way forever; and the first assignment is RECORDED, so the recorded row
 * wins even if the weights are later edited. Without the record, widening a
 * split from 50/50 to 80/20 would move customers between arms retroactively and
 * every number measured before the edit would silently stop meaning anything.
 *
 * ⛔ FAIL CLOSED. A malformed experiment, a missing pepper or an unreadable
 * salt all resolve to "no experiment": the flag's base config applies and
 * nobody is assigned. The alternative — assigning everyone to one arm when the
 * secret is missing — produces a funnel that looks split and is not.
 */

/** Weights are parts-per-million, matching the prize table's odds convention. */
export const PPM = 1_000_000

const PEPPER_ENV = "UBID_ANALYTICS_ASSIGNMENT_PEPPER"
export const MIN_PEPPER_LENGTH = 16
export const SALT_BYTES = 32

export interface VariantDef {
  name: string
  weight_ppm: number
  /** Merged OVER the flag's base config when this arm is the live one. */
  config: Record<string, unknown>
}

export interface ExperimentDef {
  key: string
  /** The flag whose config declared it. */
  flag_key: string
  /** Canonical order: sorted by name. See `variantForBucket`. */
  variants: VariantDef[]
}

export interface Assignment {
  experiment_key: string
  customer_id: string
  variant: string
  bucket_ppm: number
}

/** True when the environment can decide assignments at all. */
export const canAssign = (
  pepper: string | undefined = process.env[PEPPER_ENV]
): boolean => typeof pepper === "string" && pepper.length >= MIN_PEPPER_LENGTH

export const PEPPER_ENV_NAME = PEPPER_ENV

/* ─────────────────────────────────────────────────────────────────────────
 * Reading the definition
 * ───────────────────────────────────────────────────────────────────────── */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/**
 * Parse an `experiment` block out of a flag's config.
 *
 * Returns null for anything it cannot fully validate. A half-valid experiment
 * is worse than none: it would split traffic by rules nobody wrote down.
 */
export const experimentFrom = (flag: FlagState): ExperimentDef | null => {
  const raw = flag.config?.["experiment"]
  if (!isRecord(raw)) return null

  const key = typeof raw.key === "string" ? raw.key.trim().toLowerCase() : ""
  if (!key) return null

  const list = raw.variants
  if (!Array.isArray(list) || list.length < 2) return null

  const variants: VariantDef[] = []
  const seen = new Set<string>()
  let total = 0
  for (const entry of list) {
    if (!isRecord(entry)) return null
    const name = typeof entry.name === "string" ? entry.name.trim() : ""
    const weight = entry.weight_ppm
    if (!name || seen.has(name)) return null
    if (!Number.isSafeInteger(weight) || (weight as number) <= 0) return null
    const config = isRecord(entry.config) ? entry.config : {}
    seen.add(name)
    total += weight as number
    variants.push({ name, weight_ppm: weight as number, config })
  }
  // 🔑 Exactly 100%, like the prize table. Weights that sum to 90% would leave
  // a tenth of traffic in no arm, and a funnel that silently drops a tenth of
  // its rows is a measurement nobody can trust.
  if (total !== PPM) return null

  // Canonical order, so reordering the JSON array cannot move a customer.
  variants.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return { key, flag_key: flag.key, variants }
}

/** The experiment declared by a flag, if any. Fails closed to null. */
export const experimentFor = async (
  knex: SqlRunner,
  flag_key: string
): Promise<ExperimentDef | null> => {
  try {
    return experimentFrom(await flagFor(knex, flag_key))
  } catch {
    return null
  }
}

/* ─────────────────────────────────────────────────────────────────────────
 * Bucketing
 * ───────────────────────────────────────────────────────────────────────── */

/** NUL, so ("ab","c") and ("a","bc") cannot hash to the same message. */
const SEP = "\u0000"

/**
 * The bucket, in [0, 1_000_000).
 *
 * Eight bytes of the HMAC read as a BigInt and reduced — the bias from
 * 2^64 mod 10^6 is about one part in 10^13, which is far below anything an
 * experiment could detect, and using a BigInt avoids the float rounding that
 * reading eight bytes into a Number would introduce.
 */
export const bucketFor = (
  experiment_key: string,
  customer_id: string,
  salt: string,
  pepper: string | undefined = process.env[PEPPER_ENV]
): number | null => {
  if (!canAssign(pepper)) return null
  if (!salt || salt.length < SALT_BYTES) return null
  if (!customer_id) return null
  const digest = crypto
    .createHmac("sha256", pepper as string)
    .update([salt, experiment_key, customer_id].join(SEP))
    .digest()
  return Number(digest.readBigUInt64BE(0) % BigInt(PPM))
}

/**
 * The arm a bucket lands in, by cumulative weight over the canonical order.
 *
 * The last arm absorbs the final boundary, so a bucket can never fall off the
 * end of a correctly-summing table.
 */
export const variantForBucket = (
  variants: VariantDef[],
  bucket_ppm: number
): string | null => {
  let floor = 0
  for (const v of variants) {
    floor += v.weight_ppm
    if (bucket_ppm < floor) return v.name
  }
  return variants.length ? variants[variants.length - 1].name : null
}

/* ─────────────────────────────────────────────────────────────────────────
 * The secret
 * ───────────────────────────────────────────────────────────────────────── */

/**
 * The experiment's salt, minted on first use.
 *
 * `ON CONFLICT DO NOTHING` then re-read, so two concurrent first assignments
 * agree on one salt instead of each minting its own and bucketing the same
 * customer differently.
 *
 * ⛔ This value is never returned by any route. It is read here and used here.
 */
export const saltFor = async (
  knex: SqlRunner,
  experiment_key: string
): Promise<string | null> => {
  try {
    const existing = await knex.raw(
      `SELECT salt FROM ubid_analytics_experiment_secret WHERE experiment_key = :k`,
      { k: experiment_key }
    )
    if (existing.rows[0]?.salt) return String(existing.rows[0].salt)

    await knex.raw(
      `INSERT INTO ubid_analytics_experiment_secret (experiment_key, salt)
       VALUES (:k, :s) ON CONFLICT (experiment_key) DO NOTHING`,
      { k: experiment_key, s: crypto.randomBytes(SALT_BYTES).toString("hex") }
    )
    const after = await knex.raw(
      `SELECT salt FROM ubid_analytics_experiment_secret WHERE experiment_key = :k`,
      { k: experiment_key }
    )
    return after.rows[0]?.salt ? String(after.rows[0].salt) : null
  } catch {
    return null
  }
}

/* ─────────────────────────────────────────────────────────────────────────
 * Assignment
 * ───────────────────────────────────────────────────────────────────────── */

/** An already-recorded assignment, which outranks anything recomputed. */
export const recordedAssignment = async (
  knex: SqlRunner,
  experiment_key: string,
  customer_id: string
): Promise<Assignment | null> => {
  try {
    const { rows } = await knex.raw(
      `SELECT experiment_key, customer_id, variant, bucket_ppm
         FROM ubid_analytics_assignment
        WHERE experiment_key = :k AND customer_id = :c`,
      { k: experiment_key, c: customer_id }
    )
    const row = rows[0]
    if (!row) return null
    return {
      experiment_key: String(row.experiment_key),
      customer_id: String(row.customer_id),
      variant: String(row.variant),
      bucket_ppm: Number(row.bucket_ppm),
    }
  } catch {
    return null
  }
}

/**
 * Assign a customer to an arm, or return null.
 *
 * ⛔ NOTE THE SIGNATURE. There is no parameter by which a caller — and
 * therefore no parameter by which a request — can nominate, hint at or override
 * a variant. The inputs are the experiment and a customer id, and that is the
 * whole surface. An `override` argument added "for testing" is how this becomes
 * client-settable, so the tests assert the shape rather than trusting a comment.
 */
export const assignVariant = async (
  knex: SqlRunner,
  args: { experiment: ExperimentDef; customer_id: string }
): Promise<Assignment | null> => {
  const { experiment, customer_id } = args
  // An anonymous visitor is not in an arm. Calling them "control" would pour
  // every logged-out session into one side of the comparison.
  if (!customer_id) return null

  const already = await recordedAssignment(knex, experiment.key, customer_id)
  if (already) return already

  if (!canAssign()) return null

  const salt = await saltFor(knex, experiment.key)
  if (!salt) return null

  const bucket_ppm = bucketFor(experiment.key, customer_id, salt)
  if (bucket_ppm === null) return null

  const variant = variantForBucket(experiment.variants, bucket_ppm)
  if (!variant) return null

  try {
    await knex.raw(
      `INSERT INTO ubid_analytics_assignment
         (experiment_key, customer_id, variant, bucket_ppm)
       VALUES (:k, :c, :v, :b)
       ON CONFLICT (experiment_key, customer_id) DO NOTHING`,
      { k: experiment.key, c: customer_id, v: variant, b: bucket_ppm }
    )
  } catch {
    // The row may already be there from a concurrent request. Fall through to
    // the read: a stored assignment is the answer, whoever wrote it.
  }
  return (
    (await recordedAssignment(knex, experiment.key, customer_id)) ?? {
      experiment_key: experiment.key,
      customer_id,
      variant,
      bucket_ppm,
    }
  )
}

/**
 * The config a surface should actually use: the flag's base config with the
 * assigned arm's overrides on top, and the `experiment` block removed so no
 * downstream reader mistakes it for a threshold.
 */
export const resolveConfig = (
  flag: FlagState,
  experiment: ExperimentDef | null,
  assignment: Assignment | null
): { config: Record<string, unknown>; variant: string | null } => {
  const base = { ...(flag.config ?? {}) }
  delete base["experiment"]
  if (!experiment || !assignment) return { config: base, variant: null }
  const arm = experiment.variants.find((v) => v.name === assignment.variant)
  if (!arm) return { config: base, variant: null }
  return { config: { ...base, ...arm.config }, variant: arm.name }
}

/* ─────────────────────────────────────────────────────────────────────────
 * Keeping the client out of it
 * ───────────────────────────────────────────────────────────────────────── */

/**
 * Parameter names that would let a caller pick its own arm.
 *
 * Routes reject a request carrying any of them rather than ignoring it. Silent
 * ignoring is almost as bad: a storefront that believes it is pinning a variant
 * ships a feature whose measurements nobody can interpret, and nothing tells
 * anyone it was never honoured.
 */
export const CLIENT_VARIANT_KEYS = [
  "variant",
  "variant_name",
  "variant_override",
  "experiment_variant",
  "arm",
  "bucket",
  "bucket_ppm",
  "assignment",
  "salt",
] as const

/** The offending parameter name, or null when the request is clean. */
export const clientVariantAttempt = (
  payload: Record<string, unknown> | null | undefined
): string | null => {
  if (!payload) return null
  for (const key of CLIENT_VARIANT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(payload, key)) return key
  }
  return null
}

/**
 * How many customers sit in each arm. Null when the read fails.
 *
 * An arm with zero recorded customers is reported as zero: the assignment table
 * HAS a writer (this module), so an empty arm is a real fact about a lopsided
 * split, not a gap in observation.
 */
export const assignmentCounts = async (
  knex: SqlRunner,
  experiment: ExperimentDef
): Promise<Record<string, number> | null> => {
  try {
    const { rows } = await knex.raw(
      `SELECT variant, count(*)::bigint AS c
         FROM ubid_analytics_assignment
        WHERE experiment_key = :k
        GROUP BY variant`,
      { k: experiment.key }
    )
    const seen = new Map<string, number>()
    for (const row of rows) seen.set(String(row.variant), Number(row.c ?? 0))
    const out: Record<string, number> = {}
    for (const v of experiment.variants) out[v.name] = seen.get(v.name) ?? 0
    // An arm that is no longer in the config but still holds customers. They
    // were pinned under an older weighting and are still counted somewhere, so
    // the row is surfaced rather than dropped.
    for (const [name, count] of seen) {
      if (!(name in out)) out[name] = count
    }
    return out
  } catch {
    return null
  }
}
