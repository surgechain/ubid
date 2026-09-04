/**
 * The provider event inbox (ADR-009 §4.2).
 *
 * `record` is the only thing the webhook handler does before answering 200.
 * It must therefore be one statement and must not depend on anything that can
 * be slow, because the provider stops retrying an event it timed out on.
 */

import crypto from "crypto"

import type { PaymentEventRow, PaymentEventStatus } from "./types"

export const newEventId = () => `ubpe_${crypto.randomBytes(12).toString("hex")}`

export type RecordResult = {
  row: PaymentEventRow | null
  /** False when the provider had already delivered this event. */
  accepted: boolean
}

/**
 * Persist a delivered event.
 *
 * A redelivery collides on UNIQUE(provider, provider_event_id) and is reported
 * as `accepted: false` rather than raising: a duplicate delivery is normal
 * provider behaviour, not an error, and the handler must still answer 200 or
 * the provider will keep resending it.
 */
export const record = async (
  knex: any,
  input: {
    provider: string
    provider_event_id: string
    event_type: string
    payload: Record<string, unknown>
    signature_verified: boolean
    status?: PaymentEventStatus
  }
): Promise<RecordResult> => {
  if (!input.provider_event_id) {
    // Without the provider's own id there is no way to recognise a redelivery,
    // so accepting it would mean accepting unbounded duplicates.
    throw new Error("Provider event has no id; refusing to record an event that cannot be deduplicated")
  }

  const { rows } = await knex.raw(
    `INSERT INTO ubid_payment_event
       (id, provider, provider_event_id, event_type, payload, signature_verified, status)
     VALUES (:id, :provider, :eid, :etype, :payload::jsonb, :verified, :status)
     ON CONFLICT (provider, provider_event_id) DO NOTHING
     RETURNING *`,
    {
      id: newEventId(),
      provider: input.provider,
      eid: input.provider_event_id,
      etype: input.event_type,
      payload: JSON.stringify(input.payload),
      verified: input.signature_verified,
      status: input.status ?? "PENDING",
    }
  )

  return { row: rows[0] ?? null, accepted: rows.length > 0 }
}

/** Events waiting to be posted, oldest first so ordering is at least attempted. */
export const pending = async (knex: any, limit = 100): Promise<PaymentEventRow[]> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_payment_event
      WHERE status = 'PENDING' AND signature_verified
      ORDER BY received_at, id
      LIMIT :limit`,
    { limit }
  )
  return rows
}

export const markPosted = async (knex: any, id: string): Promise<void> => {
  await knex.raw(
    `UPDATE ubid_payment_event
        SET status = 'POSTED', posted_at = now(), attempts = attempts + 1, last_error = NULL
      WHERE id = :id`,
    { id }
  )
}

export const markIgnored = async (knex: any, id: string, reason: string): Promise<void> => {
  await knex.raw(
    `UPDATE ubid_payment_event
        SET status = 'IGNORED', attempts = attempts + 1, last_error = :reason
      WHERE id = :id`,
    { id, reason }
  )
}

/**
 * Posting did not succeed.
 *
 * The event stays PENDING by default so the next sweep retries it -- this is
 * how an out-of-order delivery recovers, since a refund that arrives before its
 * capture simply has not become postable yet.
 *
 * `terminal` marks REFUSED for something a retry cannot fix, which needs a
 * human rather than another attempt.
 */
export const markFailed = async (
  knex: any,
  id: string,
  error: string,
  terminal = false
): Promise<void> => {
  await knex.raw(
    `UPDATE ubid_payment_event
        SET status = :status, attempts = attempts + 1, last_error = :error
      WHERE id = :id`,
    { id, error: error.slice(0, 2000), status: terminal ? "REFUSED" : "PENDING" }
  )
}

export const byProviderEventId = async (
  knex: any,
  provider: string,
  providerEventId: string
): Promise<PaymentEventRow | null> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_payment_event WHERE provider = :p AND provider_event_id = :e`,
    { p: provider, e: providerEventId }
  )
  return rows[0] ?? null
}
