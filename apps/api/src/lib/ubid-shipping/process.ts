/**
 * Carrier event → normalised shipment state.
 *
 * Runs off the request path. Every decision here is designed so that replaying
 * the whole inbox in any order converges to the same shipment state.
 */

import * as inbox from "./inbox"
import { decideTransition, mapStatus, UnknownCarrierStatus, type StatusMap } from "./carrier/normalize"
import type { ShipmentState } from "./types"

export type ProcessOutcome =
  | { result: "APPLIED"; from: ShipmentState; to: ShipmentState }
  | { result: "IGNORED"; reason: string; state: ShipmentState }
  | { result: "REFUSED"; reason: string }
  | { result: "FAILED"; reason: string }

const TIMESTAMP_COLUMN: Partial<Record<ShipmentState, string>> = {
  PICKED_UP: "picked_up_at",
  DELIVERED: "delivered_at",
  CANCELLED: "cancelled_at",
}

/**
 * Apply one recorded event.
 *
 * The shipment row is locked FOR UPDATE so two workers handling two events for
 * the same waybill cannot both read the old state and both decide they are the
 * progression — a lost update here would silently drop a delivery.
 */
export const processEvent = async (
  knex: any,
  event: any,
  statusMaps: Record<string, StatusMap>
): Promise<ProcessOutcome> => {
  if (!event.signature_verified) {
    const reason = "event signature was never verified; refusing to move shipment state"
    await inbox.markRefused(knex, event.id, reason)
    return { result: "REFUSED", reason }
  }
  if (!event.awb) {
    const reason = "event carries no waybill; cannot attribute it to a shipment"
    await inbox.markRefused(knex, event.id, reason)
    return { result: "REFUSED", reason }
  }

  const map = statusMaps[event.carrier]
  if (!map) {
    const reason = `no status vocabulary registered for carrier ${event.carrier}`
    await inbox.markRefused(knex, event.id, reason)
    return { result: "REFUSED", reason }
  }

  let incoming: ShipmentState
  try {
    incoming = mapStatus(event.carrier, map, event.raw_status ?? "")
  } catch (e) {
    // The load-bearing refusal: an unrecognised carrier string never becomes
    // IN_TRANSIT or DELIVERED by assumption. It stops and asks for a human.
    if (e instanceof UnknownCarrierStatus) {
      await inbox.markRefused(knex, event.id, e.message)
      return { result: "REFUSED", reason: e.message }
    }
    throw e
  }

  const { rows } = await knex.raw(
    `SELECT id, state, last_event_at FROM ubid_shipment
      WHERE carrier = :carrier AND awb = :awb
      FOR UPDATE`,
    { carrier: event.carrier, awb: event.awb }
  )
  const shipment = rows[0]
  if (!shipment) {
    // Not refused: a tracking event can outrun the booking commit. Left FAILED
    // so the sweep retries it rather than discarding a real carrier update.
    const reason = `no shipment for ${event.carrier} waybill ${event.awb} (yet)`
    await inbox.markFailed(knex, event.id, reason)
    return { result: "FAILED", reason }
  }

  const decision = decideTransition(shipment.state as ShipmentState, incoming, {
    current_at: shipment.last_event_at ? new Date(shipment.last_event_at) : null,
    incoming_at: event.occurred_at ? new Date(event.occurred_at) : null,
  })

  if (!decision.apply) {
    await inbox.markIgnored(knex, event.id, decision.reason, incoming)
    return { result: "IGNORED", reason: decision.reason, state: shipment.state }
  }

  const tsCol = TIMESTAMP_COLUMN[incoming]
  const tsSet = tsCol ? `, ${tsCol} = COALESCE(${tsCol}, COALESCE(:occurred::timestamptz, now()))` : ""
  await knex.raw(
    `UPDATE ubid_shipment
        SET state = :state, updated_at = now(),
            last_event_at = COALESCE(:evat::timestamptz, now())${tsSet}
      WHERE id = :id`,
    {
      id: shipment.id, state: incoming, evat: event.occurred_at ?? null,
      ...(tsCol ? { occurred: event.occurred_at ?? null } : {}),
    }
  )
  await inbox.markProcessed(knex, event.id, incoming)
  return { result: "APPLIED", from: shipment.state, to: incoming }
}

/** Drain the inbox. Safe to run at any frequency; every path is idempotent. */
export const processPending = async (
  knex: any,
  statusMaps: Record<string, StatusMap>,
  limit = 100
): Promise<{ applied: number; ignored: number; refused: number; failed: number }> => {
  const pending = await inbox.listPending(knex, limit)
  const tally = { applied: 0, ignored: 0, refused: 0, failed: 0 }
  for (const ev of pending) {
    const out = await processEvent(knex, ev, statusMaps)
    if (out.result === "APPLIED") tally.applied++
    else if (out.result === "IGNORED") tally.ignored++
    else if (out.result === "REFUSED") tally.refused++
    else tally.failed++
  }
  return tally
}
