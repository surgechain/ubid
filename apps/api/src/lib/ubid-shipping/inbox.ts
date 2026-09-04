/**
 * The carrier event inbox (ADR-010 §5).
 *
 * Same discipline as the payment event inbox, for the same reason: verify the
 * signature, persist in one statement, acknowledge, and process later. A
 * carrier that gives up retrying after a timeout would otherwise turn a slow
 * shipment query into a permanently lost tracking update.
 */

import crypto from "crypto"

export const newEventId = () => `ubse_${crypto.randomBytes(12).toString("hex")}`

export type ShipmentEventStatus = "PENDING" | "PROCESSED" | "FAILED" | "REFUSED" | "IGNORED"

export type RecordResult = { row: any | null; accepted: boolean }

/**
 * Persist a delivered carrier event.
 *
 * A redelivery collides on UNIQUE(carrier, carrier_event_id) and comes back
 * `accepted: false` rather than raising — duplicate delivery is normal carrier
 * behaviour, and the handler must still answer 200 or it will be resent
 * forever.
 */
export const record = async (
  knex: any,
  input: {
    carrier: string
    carrier_event_id: string
    awb?: string | null
    event_type: string
    raw_status?: string | null
    occurred_at?: string | null
    payload: Record<string, unknown>
    signature_verified: boolean
  }
): Promise<RecordResult> => {
  if (!input.carrier_event_id) {
    // Without the carrier's own id a redelivery is unrecognisable, so
    // accepting it would mean accepting unbounded duplicates.
    throw new Error(
      "Carrier event has no id; refusing to record an event that cannot be deduplicated"
    )
  }
  if (!input.carrier) {
    throw new Error("Carrier event has no carrier; refusing to record an unattributable event")
  }

  const { rows } = await knex.raw(
    `INSERT INTO ubid_shipment_event
       (id, carrier, carrier_event_id, awb, event_type, raw_status, occurred_at,
        payload, signature_verified, status)
     VALUES (:id, :carrier, :eid, :awb, :etype, :raw, :occurred, :payload::jsonb,
             :verified, 'PENDING')
     ON CONFLICT (carrier, carrier_event_id) DO NOTHING
     RETURNING *`,
    {
      id: newEventId(),
      carrier: input.carrier,
      eid: input.carrier_event_id,
      awb: input.awb ?? null,
      etype: input.event_type,
      raw: input.raw_status ?? null,
      occurred: input.occurred_at ?? null,
      payload: JSON.stringify(input.payload ?? {}),
      verified: input.signature_verified,
    }
  )
  return { row: rows[0] ?? null, accepted: rows.length > 0 }
}

export const listPending = async (knex: any, limit = 100): Promise<any[]> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_shipment_event
      WHERE status IN ('PENDING','FAILED')
      ORDER BY received_at ASC
      LIMIT :limit`,
    { limit }
  )
  return rows
}

export const markProcessed = async (
  knex: any, id: string, mapped_state: string | null
): Promise<void> => {
  await knex.raw(
    `UPDATE ubid_shipment_event
        SET status = 'PROCESSED', processed_at = now(), mapped_state = :mapped,
            last_error = NULL
      WHERE id = :id`,
    { id, mapped: mapped_state }
  )
}

/**
 * A failure stays PENDING-shaped so the sweep picks it up again. It is never
 * marked PROCESSED — a failure recorded as success is never retried, and the
 * tracking update disappears silently. The payments lane found that exact
 * shape by mutation; the DDL here refuses it outright.
 */
export const markFailed = async (knex: any, id: string, error: string): Promise<void> => {
  await knex.raw(
    `UPDATE ubid_shipment_event
        SET status = 'FAILED', attempts = attempts + 1, last_error = :err
      WHERE id = :id`,
    { id, err: error.slice(0, 2000) }
  )
}

/** Terminal refusal: a human has to look. Never retried, never applied. */
export const markRefused = async (knex: any, id: string, error: string): Promise<void> => {
  await knex.raw(
    `UPDATE ubid_shipment_event
        SET status = 'REFUSED', attempts = attempts + 1, last_error = :err
      WHERE id = :id`,
    { id, err: error.slice(0, 2000) }
  )
}

/** Recorded, understood, and deliberately not a state change (stale/duplicate). */
export const markIgnored = async (
  knex: any, id: string, reason: string, mapped_state: string | null
): Promise<void> => {
  await knex.raw(
    `UPDATE ubid_shipment_event
        SET status = 'IGNORED', last_error = :reason, mapped_state = :mapped
      WHERE id = :id`,
    { id, reason, mapped: mapped_state }
  )
}
