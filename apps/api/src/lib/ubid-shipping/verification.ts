/**
 * F-31 · How a pickup address becomes SERVICEABLE.
 *
 * The DDL already states the rule this file implements:
 *
 *   CHECK (serviceability <> 'SERVICEABLE' OR verified_at IS NOT NULL)
 *
 * — SERVICEABLE is a claim a carrier made at a moment in time, so it cannot be
 * self-asserted and it cannot be undated. Until now nothing could satisfy it:
 * the only writer set 'UNKNOWN' on edit, so `assertOriginUsable` guarded a door
 * no key existed for.
 *
 * 🔑 What "verified" means here, stated plainly: **a connected carrier answered
 * `serviceability(origin, destination)` affirmatively for the exact address the
 * table currently holds.** Nothing weaker counts. In particular it is NOT:
 * a postal-code regex (that is `validateOrigin`, and it runs first as a
 * precondition), a province allow-list of our own invention, or the mere fact
 * that a seller filled the form in.
 *
 * ⛔ Which means that today, with no carrier credentials anywhere, this path
 * CANNOT verify anything in production — and that is the honest outcome, not a
 * gap. Two independent refusals enforce it:
 *
 *   1. `getCarrier` raises `CarrierNotConnected` when no credentialed adapter
 *      is registered. In production that is every adapter, so verification
 *      stops before a carrier is ever asked.
 *   2. A carrier that declares itself `simulated` is refused as a source of
 *      verification unless the process is non-production AND has explicitly
 *      opted in. This gate does not consult the registry, so it still refuses
 *      a simulator that reached the registry some other way.
 *
 * The alternative — a local "check" that always answers yes — would set
 * SERVICEABLE on every address a seller typed in, stamp `verified_at` to
 * satisfy the constraint, and turn the fail-closed gate into a formality. That
 * is the defect this lane exists to avoid, so the mechanism refuses instead.
 */

import { getCarrier } from "./carrier/base"
import { validateOrigin } from "./origin"
import { OriginRejected, pickupAddressById } from "./repo"
import type {
  Destination, PickupAddressRow, PickupOrigin, Serviceability, SqlRunner,
} from "./types"

export class VerificationRefused extends Error {
  readonly carrier: string
  constructor(carrier: string, reason: string) {
    super(`refusing to record a serviceability verification from ${carrier}: ${reason}`)
    this.name = "VerificationRefused"
    this.carrier = carrier
  }
}

export interface VerificationEnv {
  NODE_ENV?: string
  /** Opt-in for simulated verification. Only the exact string 'true' counts. */
  UBID_ALLOW_SIMULATED_VERIFICATION?: string
}

const isProduction = (env: VerificationEnv) =>
  (env.NODE_ENV ?? "").toLowerCase() === "production"

/**
 * May a simulated carrier's answer be recorded as a verification?
 *
 * Exported so the decision is testable on its own rather than only observable
 * through whatever a verification attempt happened to write.
 */
export const simulatedVerificationAllowed = (
  env: VerificationEnv
): { allowed: boolean; reason?: string } => {
  if (env.UBID_ALLOW_SIMULATED_VERIFICATION !== "true") {
    return { allowed: false, reason: "UBID_ALLOW_SIMULATED_VERIFICATION is not 'true'" }
  }
  if (isProduction(env)) {
    // The load-bearing refusal, and deliberately second: an explicit opt-in
    // still cannot make a simulation into a carrier confirmation in production.
    return { allowed: false, reason: "NODE_ENV is production" }
  }
  return { allowed: true }
}

export interface VerifyInput {
  seller_id: string
  address_id: string
  carrier_id: string
  /**
   * The destination the coverage question is asked about.
   *
   * Required, with no default. The carrier contract answers serviceability for
   * a ROUTE, and a destination invented here would make the recorded answer a
   * claim about a shipment nobody is sending.
   */
  destination: Destination
  env?: VerificationEnv
}

export interface VerificationOutcome {
  pickup_address_id: string
  serviceability: Serviceability
  serviceability_reason: string | null
  verified_at: string | null
  carrier: string
}

const asOrigin = (row: PickupAddressRow): PickupOrigin => ({
  id: row.id,
  seller_id: row.seller_id,
  contact_name: row.contact_name,
  contact_phone: row.contact_phone,
  country_code: row.country_code,
  region: row.region,
  province: row.province,
  city_municipality: row.city_municipality,
  barangay: row.barangay,
  street_address: row.street_address,
  postal_code: row.postal_code,
  landmark: row.landmark ?? null,
})

/**
 * Ask a connected carrier whether it covers this stored origin, and record the
 * answer. Returns null when the seller does not own an address with this id —
 * not found rather than forbidden, because the read is scoped in SQL.
 */
export const verifyPickupAddress = async (
  knex: SqlRunner, input: VerifyInput
): Promise<VerificationOutcome | null> => {
  const row = await pickupAddressById(knex, input.seller_id, input.address_id)
  if (!row) return null

  // Precondition, not verification. A malformed address is refused locally so
  // a carrier is never asked a question about an address it cannot route.
  const stored = validateOrigin(asOrigin(row))
  if (!stored.ok) throw new OriginRejected(stored.missing, stored.reason)
  const dest = validateOrigin(input.destination as Partial<PickupOrigin>)
  if (!dest.ok) {
    throw new OriginRejected(
      dest.missing.map((f) => `destination.${f}`),
      dest.reason ?? "the destination to probe is not a routable address"
    )
  }

  // Gate 1 — registry. Raises CarrierNotConnected with no credentialed adapter.
  const carrier = getCarrier(input.carrier_id)

  // Gate 2 — independent of the registry. A simulator's answer is not a
  // carrier's confirmation, and in production it is never accepted as one.
  const env = input.env ?? (process.env as VerificationEnv)
  if (carrier.capabilities.simulated) {
    const permitted = simulatedVerificationAllowed(env)
    if (!permitted.allowed) {
      throw new VerificationRefused(
        carrier.id,
        `${permitted.reason}; a simulated answer would stamp verified_at for a route no courier has confirmed`
      )
    }
  }

  // 🔑 The version of the row the question is about. A carrier's answer
  // describes THIS version and no other, so the write below refuses if anything
  // changed in the meantime.
  //
  // Read as text on purpose: `timestamptz` keeps microseconds and a JavaScript
  // Date keeps milliseconds, so a value round-tripped through the driver no
  // longer equals the one in the column — the guard would refuse every
  // verification rather than only the raced ones.
  const { rows: version } = await knex.raw<{ seen: string }>(
    `SELECT updated_at::text AS seen FROM ubid_seller_pickup_address WHERE id = :id`,
    { id: row.id }
  )
  const seen_updated_at = version[0]?.seen
  if (!seen_updated_at) return null

  const answer = await carrier.serviceability(asOrigin(row), input.destination)

  // Only an affirmative answer stamps verified_at, and the two move together:
  // the state and its timestamp are written in one statement so no path can
  // produce SERVICEABLE with a stale or absent verification time.
  const serviceability: Serviceability = answer.ok ? "SERVICEABLE" : "NOT_SERVICEABLE"
  const reason = answer.ok
    ? `confirmed by ${carrier.id}${carrier.capabilities.simulated ? " (SIMULATED — not a carrier confirmation)" : ""}`
    : answer.reason ?? `${carrier.id} does not cover this route`

  const { rows } = await knex.raw<PickupAddressRow>(
    `UPDATE ubid_seller_pickup_address
        SET serviceability = :state,
            serviceability_reason = :reason,
            verified_at = CASE WHEN :state = 'SERVICEABLE' THEN now() ELSE NULL END,
            carrier_codes = carrier_codes || :codes::jsonb,
            updated_at = now()
      WHERE id = :id AND seller_id = :s AND deleted_at IS NULL
        AND updated_at::text = :seen
      RETURNING *`,
    {
      id: row.id, s: input.seller_id, state: serviceability, reason,
      codes: JSON.stringify({ [carrier.id]: { checked: serviceability } }),
      seen: seen_updated_at,
    }
  )
  const updated = rows[0]
  // ⛔ Zero rows means the address was edited while the carrier was being
  // asked. `updatePickupAddress` has already set it back to UNKNOWN, and
  // stamping SERVICEABLE now would record a confirmation for an address no
  // courier has seen. The refusal is the correct outcome: ask again.
  if (!updated) {
    throw new VerificationRefused(
      carrier.id,
      `the pickup address changed while ${carrier.id} was being asked about it; ` +
      "the answer describes an address that is no longer stored"
    )
  }

  return {
    pickup_address_id: updated.id,
    serviceability: updated.serviceability,
    serviceability_reason: updated.serviceability_reason,
    verified_at: updated.verified_at,
    carrier: carrier.id,
  }
}
