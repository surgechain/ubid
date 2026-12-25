/**
 * Booking a shipment — where a waybill comes into existence.
 *
 * The hazard this file exists for: a booking call that times out may still
 * have created a waybill. Retrying blindly gives the seller two waybills for
 * one parcel, and they pay for both. So a retry looks before it books.
 */

import crypto from "crypto"

import { assertDestinationUsable, assertOriginUsable } from "./origin"
import { BookingFailed, getCarrier, type BookRequest } from "./carrier/base"
import type {
  Booking, Destination, Parcel, PickupOrigin, Serviceability, ShipmentState, SqlRunner,
} from "./types"

export const newShipmentId = () => `ubshp_${crypto.randomBytes(12).toString("hex")}`

/**
 * A booking key derived from the shipment's identity, not from a clock or a
 * counter, so a retry after a crash produces the SAME key and therefore
 * collides instead of duplicating.
 *
 * 🔑 The FULFILLMENT is part of that identity, not just the order and the
 * seller. Medusa fulfils partially: one seller's order can become two parcels,
 * each its own fulfillment, each needing its own waybill. Keyed on (order,
 * seller) alone the second parcel collides with the first and is handed the
 * first parcel's AWB — one waybill, two boxes, and the second box travels
 * unlabelled. There is deliberately no default: a caller that cannot say which
 * fulfillment it is booking cannot be given a correct key, so `bookShipment`
 * refuses rather than falling back to the colliding scope.
 */
export const bookingKeyFor = (
  order_id: string,
  seller_id: string,
  fulfillment_id: string,
  attempt_scope = "v1"
) =>
  `bk_${crypto.createHash("sha256")
    .update(`${order_id}|${seller_id}|${fulfillment_id}|${attempt_scope}`)
    .digest("hex")
    .slice(0, 32)}`

/**
 * A booking asked for against a key whose shipment was already cancelled.
 *
 * Distinct from a carrier failure: the carrier is fine, the waybill is simply
 * dead. Re-using the key would ask a key-idempotent carrier to hand the
 * cancelled AWB back, and recording that as BOOKED would put a cancelled
 * waybill on a live parcel.
 */
export class ShipmentCancelled extends Error {
  readonly shipment_id: string
  constructor(shipment_id: string) {
    super(
      `shipment ${shipment_id} for this booking key was cancelled; ` +
      `re-shipping needs a new fulfillment, not the cancelled waybill`
    )
    this.name = "ShipmentCancelled"
    this.shipment_id = shipment_id
  }
}

export interface BookInput {
  order_id: string
  seller_id: string
  /** The Medusa fulfillment this parcel belongs to. Part of the booking key. */
  fulfillment_id: string
  carrier_id: string
  service_code: string
  origin: PickupOrigin | null
  origin_serviceability: Serviceability | null
  origin_reason?: string | null
  destination: Destination
  parcel: Parcel
  currency_code: string
  quoted_amount_minor: number | null
  quote_is_fallback?: boolean
  pickup_address_id?: string | null
}

/** Only the columns the booking path reads back. */
interface ShipmentRow {
  id: string
  carrier: string
  awb: string | null
  label_ref: string | null
  state: ShipmentState
}

export const bookShipment = async (knex: SqlRunner, input: BookInput): Promise<{
  shipment_id: string; booking: Booking; recovered: boolean
}> => {
  // F-31 gate, before anything is written or any carrier is called.
  assertOriginUsable(input.seller_id, input.origin, input.origin_serviceability, input.origin_reason)

  // 🔑 The OTHER end of the route, gated here and not only where a destination
  // happens to be derived.
  //
  // `assertOriginUsable` guarded where the parcel is collected and nothing
  // guarded where it goes. The provider's `destinationFromOrderAddress`
  // validates what it derives from the order — but that is one caller. Any
  // other caller of `bookShipment` (the lifecycle suite, a future workflow, a
  // backfill) handed its destination straight to `carrier.book`, so a waybill
  // could be bought for an address with no barangay: by Medusa's rules a
  // complete address, by a PH rider's a street with no neighbourhood. The check
  // is cheap and the gate belongs where the write and the carrier call are, so
  // it runs for the derived path and the explicit one alike.
  //
  // Order matters: the origin gate stays FIRST, so a seller whose address was
  // never verified is still refused with that reason rather than with whatever
  // the buyer's address happens to be missing.
  assertDestinationUsable(input.destination)

  if (!input.fulfillment_id) {
    throw new Error(
      "ubid-shipping: refusing to book without a fulfillment id — the booking key would " +
      "collide with every other parcel of this order"
    )
  }

  const booking_key = bookingKeyFor(input.order_id, input.seller_id, input.fulfillment_id)

  const byKey = async (): Promise<ShipmentRow | undefined> =>
    (await knex.raw<ShipmentRow>(
      `SELECT id, carrier, awb, label_ref, state FROM ubid_shipment WHERE booking_key = :k`,
      { k: booking_key }
    )).rows[0]

  // Resolved before any write: an unregistered or uncredentialed carrier must
  // refuse without leaving a shipment row behind.
  const carrier = getCarrier(input.carrier_id)

  let row = await byKey()
  // True when somebody else created the row — this call or an earlier one may
  // already have reached the carrier under this key. Our own fresh INSERT has
  // not, so it must not trigger a pointless lookup.
  let claimed_elsewhere = row !== undefined

  if (!row) {
    const { rows: inserted } = await knex.raw<ShipmentRow>(
      `INSERT INTO ubid_shipment
         (id, order_id, seller_id, carrier, service_code, state, quoted_amount_minor,
          currency_code, quote_is_fallback, declared_weight_grams, pickup_address_id, booking_key)
       VALUES (:id, :order, :seller, :carrier, :svc, 'BOOKING', :quoted, :cur,
               :fallback, :weight, :addr, :k)
       ON CONFLICT (booking_key) WHERE booking_key IS NOT NULL DO NOTHING
       RETURNING id, carrier, awb, label_ref, state`,
      {
        id: newShipmentId(), order: input.order_id, seller: input.seller_id,
        carrier: input.carrier_id, svc: input.service_code,
        quoted: input.quoted_amount_minor, cur: input.currency_code,
        fallback: input.quote_is_fallback ?? false,
        weight: input.parcel.chargeable_weight_grams,
        addr: input.pickup_address_id ?? null, k: booking_key,
      }
    )
    row = inserted[0]
    if (!row) {
      // 🔑 Lost the race. `DO NOTHING` inserted nothing, so the id we generated
      // names no row: without reading the winner's row back, every later write
      // in this call would hit 0 rows and the carrier's answer — a real waybill —
      // would never be persisted anywhere.
      row = await byKey()
      claimed_elsewhere = true
    }
    if (!row) {
      throw new Error(`ubid-shipping: booking key ${booking_key} neither inserted nor readable`)
    }
  }

  // A cancelled key is spent. Returning it would hand back a dead waybill;
  // booking under it again would ask the carrier for the same one.
  if (row.state === "CANCELLED") throw new ShipmentCancelled(row.id)

  // An existing booked shipment for this key is the answer, not a conflict.
  if (row.awb) {
    return {
      shipment_id: row.id,
      booking: { carrier: row.carrier, awb: row.awb, label_ref: row.label_ref },
      recovered: false,
    }
  }

  const shipment_id = row.id
  const req: BookRequest = {
    origin: input.origin, destination: input.destination, parcel: input.parcel,
    currency_code: input.currency_code, service_code: input.service_code,
    order_id: input.order_id, seller_id: input.seller_id, booking_key,
  }

  let booking: Booking | null = null
  let recovered = false

  // 🔑 A row left in BOOKING by somebody else is the crash case: the carrier
  // call may have succeeded and died before the UPDATE. Booking again would buy
  // a second waybill for the same parcel, so look first.
  // A failing lookup is deliberately NOT swallowed: not knowing what the
  // carrier holds is the one state in which booking again is unsafe.
  if (claimed_elsewhere && row.state === "BOOKING" && carrier.findBooking) {
    const found = await carrier.findBooking(booking_key)
    if (found) {
      booking = found
      recovered = true
    }
  }

  if (!booking) {
    try {
      booking = await carrier.book(req)
    } catch (e) {
      if (e instanceof BookingFailed && e.possibly_created && carrier.findBooking) {
        // The orphan case. Ask the carrier what it already holds for this key
        // before ever booking again.
        const found = await carrier.findBooking(booking_key)
        if (found) {
          booking = found
          recovered = true
        } else {
          await markBookingFailed(knex, shipment_id, e.message)
          throw e
        }
      } else {
        await markBookingFailed(knex, shipment_id, e instanceof Error ? e.message : String(e))
        throw e
      }
    }
  }

  await knex.raw(
    `UPDATE ubid_shipment
        SET state = 'BOOKED', awb = :awb, label_ref = :label,
            charged_weight_grams = COALESCE(:cw, charged_weight_grams),
            booked_at = now(), updated_at = now(), failure_reason = NULL
      WHERE id = :id`,
    {
      id: shipment_id, awb: booking.awb, label: booking.label_ref ?? null,
      cw: booking.charged_weight_grams ?? null,
    }
  )
  return { shipment_id, booking, recovered }
}

const markBookingFailed = async (knex: SqlRunner, shipment_id: string, reason: string) => {
  // Stays DRAFT, never BOOKED: a shipment that claims to be booked without a
  // waybill is the orphan state the DDL refuses anyway.
  await knex.raw(
    `UPDATE ubid_shipment
        SET state = 'DRAFT', failure_reason = :r, updated_at = now()
      WHERE id = :id`,
    { id: shipment_id, r: reason.slice(0, 2000) }
  )
}

/** Find the shipment a waybill belongs to, so a cancel can reach its row. */
export const shipmentIdByAwb = async (
  knex: SqlRunner, carrier_id: string, awb: string
): Promise<string | null> => {
  const { rows } = await knex.raw<{ id: string }>(
    `SELECT id FROM ubid_shipment WHERE carrier = :c AND awb = :awb`,
    { c: carrier_id, awb }
  )
  return rows[0]?.id ?? null
}

/**
 * Cancellation. After pickup the carrier decides, and it may refuse.
 *
 * The booking key stays on the cancelled row on purpose. Releasing it would let
 * the same key be booked again, and a key-idempotent carrier would answer with
 * the waybill it just cancelled; holding it makes that retry a refusal instead.
 */
export const cancelShipment = async (knex: SqlRunner, shipment_id: string): Promise<{
  cancelled: boolean; reason?: string
}> => {
  const { rows } = await knex.raw<{ state: ShipmentState; awb: string | null; carrier: string }>(
    `SELECT state, awb, carrier FROM ubid_shipment WHERE id = :id`, { id: shipment_id }
  )
  const s = rows[0]
  if (!s) throw new Error(`no shipment ${shipment_id}`)
  if (s.state === "CANCELLED") return { cancelled: true }
  if (["DELIVERED", "RETURNED", "LOST"].includes(s.state)) {
    return { cancelled: false, reason: `shipment is already ${s.state}` }
  }

  if (!s.awb) {
    await knex.raw(
      `UPDATE ubid_shipment SET state='CANCELLED', cancelled_at=now(), updated_at=now() WHERE id=:id`,
      { id: shipment_id }
    )
    return { cancelled: true }
  }

  const carrier = getCarrier(s.carrier)
  const res = await carrier.cancel(s.awb)
  if (!res.cancelled) return res
  await knex.raw(
    `UPDATE ubid_shipment SET state='CANCELLED', cancelled_at=now(), updated_at=now() WHERE id=:id`,
    { id: shipment_id }
  )
  return { cancelled: true }
}
