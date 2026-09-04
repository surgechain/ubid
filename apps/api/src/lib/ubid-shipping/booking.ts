/**
 * Booking a shipment — where a waybill comes into existence.
 *
 * The hazard this file exists for: a booking call that times out may still
 * have created a waybill. Retrying blindly gives the seller two waybills for
 * one parcel, and they pay for both. So a retry looks before it books.
 */

import crypto from "crypto"

import { assertOriginUsable } from "./origin"
import { BookingFailed, getCarrier, type BookRequest } from "./carrier/base"
import type { Booking, Destination, Parcel, PickupOrigin, Serviceability } from "./types"

export const newShipmentId = () => `ubshp_${crypto.randomBytes(12).toString("hex")}`

/**
 * A booking key derived from the order, not from a clock or a counter, so a
 * retry after a crash produces the SAME key and therefore collides instead of
 * duplicating.
 */
export const bookingKeyFor = (order_id: string, seller_id: string, attempt_scope = "v1") =>
  `bk_${crypto.createHash("sha256").update(`${order_id}|${seller_id}|${attempt_scope}`).digest("hex").slice(0, 32)}`

export interface BookInput {
  order_id: string
  seller_id: string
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

export const bookShipment = async (knex: any, input: BookInput): Promise<{
  shipment_id: string; booking: Booking; recovered: boolean
}> => {
  // F-31 gate, before anything is written or any carrier is called.
  assertOriginUsable(input.seller_id, input.origin, input.origin_serviceability, input.origin_reason)

  const booking_key = bookingKeyFor(input.order_id, input.seller_id)

  // An existing booked shipment for this key is the answer, not a conflict.
  const { rows: existing } = await knex.raw(
    `SELECT * FROM ubid_shipment WHERE booking_key = :k`, { k: booking_key }
  )
  if (existing[0]?.awb) {
    return {
      shipment_id: existing[0].id,
      booking: { carrier: existing[0].carrier, awb: existing[0].awb, label_ref: existing[0].label_ref },
      recovered: false,
    }
  }

  const shipment_id = existing[0]?.id ?? newShipmentId()
  if (!existing[0]) {
    await knex.raw(
      `INSERT INTO ubid_shipment
         (id, order_id, seller_id, carrier, service_code, state, quoted_amount_minor,
          currency_code, quote_is_fallback, declared_weight_grams, pickup_address_id, booking_key)
       VALUES (:id, :order, :seller, :carrier, :svc, 'BOOKING', :quoted, :cur,
               :fallback, :weight, :addr, :k)
       ON CONFLICT (booking_key) WHERE booking_key IS NOT NULL DO NOTHING`,
      {
        id: shipment_id, order: input.order_id, seller: input.seller_id,
        carrier: input.carrier_id, svc: input.service_code,
        quoted: input.quoted_amount_minor, cur: input.currency_code,
        fallback: input.quote_is_fallback ?? false,
        weight: input.parcel.chargeable_weight_grams,
        addr: input.pickup_address_id ?? null, k: booking_key,
      }
    )
  }

  const carrier = getCarrier(input.carrier_id)
  const req: BookRequest = {
    origin: input.origin, destination: input.destination, parcel: input.parcel,
    currency_code: input.currency_code, service_code: input.service_code,
    order_id: input.order_id, seller_id: input.seller_id, booking_key,
  }

  let booking: Booking
  let recovered = false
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

const markBookingFailed = async (knex: any, shipment_id: string, reason: string) => {
  // Stays DRAFT, never BOOKED: a shipment that claims to be booked without a
  // waybill is the orphan state the DDL refuses anyway.
  await knex.raw(
    `UPDATE ubid_shipment
        SET state = 'DRAFT', failure_reason = :r, updated_at = now()
      WHERE id = :id`,
    { id: shipment_id, r: reason.slice(0, 2000) }
  )
}

/** Cancellation. After pickup the carrier decides, and it may refuse. */
export const cancelShipment = async (knex: any, shipment_id: string): Promise<{
  cancelled: boolean; reason?: string
}> => {
  const { rows } = await knex.raw(`SELECT * FROM ubid_shipment WHERE id = :id`, { id: shipment_id })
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
