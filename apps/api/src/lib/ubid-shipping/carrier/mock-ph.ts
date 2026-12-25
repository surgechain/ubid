/**
 * A mock Philippine carrier.
 *
 * Its purpose is to prove the contract end to end — quote → book → AWB →
 * label → tracking → delivered/failed/RTS/cancel — with no credentials and no
 * network, so the entire failure matrix is provable before any real carrier
 * answers. It is deterministic: no clocks, no randomness, so a test that
 * passes today passes tomorrow.
 *
 * It is NOT a J&T simulator. Nothing here encodes a real carrier's behaviour,
 * because a mock built to match assumptions about J&T Philippines would
 * quietly become the specification we never verified.
 */

import type { Booking, Quote, TrackingEvent } from "../types"
import {
  BookingFailed, CarrierNotConnected, NotServiceable, RateUnavailable,
  type BookRequest, type CarrierCapabilities, type RateRequest, type UbidCarrier,
} from "./base"
import { mapStatus, type StatusMap } from "./normalize"

export const MOCK_STATUS_MAP: StatusMap = {
  BOOKED: "BOOKED",
  PICKED_UP: "PICKED_UP",
  IN_TRANSIT: "IN_TRANSIT",
  OUT_FOR_DELIVERY: "OUT_FOR_DELIVERY",
  DELIVERED: "DELIVERED",
  DELIVERY_FAILED: "FAILED_DELIVERY",
  RETURNING: "RETURNING",
  RETURNED: "RETURNED",
  CANCELLED: "CANCELLED",
  LOST: "LOST",
}

export interface MockConfig {
  connected?: boolean
  /** Provinces the mock refuses, to exercise the unserviceable path. */
  unserviceable_provinces?: string[]
  fail_rating?: boolean
  /** Booking times out; the waybill may or may not exist on the carrier side. */
  booking_timeout?: boolean
  /** The AWB the carrier would have created during that timeout. */
  orphan_awb?: string | null
  cancel_after_pickup_refused?: boolean
  cod?: boolean
}

export class MockPhCarrier implements UbidCarrier {
  readonly id = "mock_ph"
  readonly capabilities: CarrierCapabilities
  private cfg: MockConfig
  private seq = 0
  private bookings = new Map<string, Booking>()
  private pickedUp = new Set<string>()

  constructor(cfg: MockConfig = {}) {
    this.cfg = { connected: true, ...cfg }
    this.capabilities = {
      rating: true, booking: true, label: true, pickup_scheduling: true,
      tracking_webhook: true, tracking_polling: true, cancellation: true,
      returns: true, cod: cfg.cod ?? true, simulated: true,
    }
  }

  isConnected(): boolean {
    return this.cfg.connected !== false
  }

  private assertConnected() {
    if (!this.isConnected()) throw new CarrierNotConnected(this.id, "mock configured as disconnected")
  }

  async serviceability(origin: { province: string }, destination: { province: string }) {
    this.assertConnected()
    const blocked = (this.cfg.unserviceable_provinces ?? []).map((p) => p.toLowerCase())
    for (const [who, p] of [["origin", origin.province], ["destination", destination.province]] as const) {
      if (blocked.includes(String(p).toLowerCase())) {
        return { ok: false, reason: `${who} province ${p} is outside the network` }
      }
    }
    return { ok: true }
  }

  async rate(req: RateRequest): Promise<Quote[]> {
    this.assertConnected()
    if (this.cfg.fail_rating) throw new RateUnavailable(this.id, "rating service unavailable")
    const s = await this.serviceability(req.origin, req.destination)
    if (!s.ok) throw new NotServiceable(this.id, s.reason ?? "unserviceable")

    // Deterministic: a base fee plus a per-kilo step on CHARGEABLE weight, so
    // a light bulky parcel prices on volume exactly as a real carrier bills it.
    const kg = Math.ceil(req.parcel.chargeable_weight_grams / 1000)
    const standard = 8500 + (kg - 1) * 3000
    const express = Math.round(standard * 1.6)
    return [
      { carrier: this.id, service_code: "STD", service_name: "Standard",
        amount_minor: standard, currency_code: req.currency_code, is_fallback: false,
        estimated_days_min: 3, estimated_days_max: 5, cod_supported: this.capabilities.cod },
      { carrier: this.id, service_code: "EXP", service_name: "Express",
        amount_minor: express, currency_code: req.currency_code, is_fallback: false,
        estimated_days_min: 1, estimated_days_max: 2, cod_supported: this.capabilities.cod },
    ]
  }

  async book(req: BookRequest): Promise<Booking> {
    this.assertConnected()
    const existing = this.bookings.get(req.booking_key)
    if (existing) return existing

    if (this.cfg.booking_timeout) {
      // The carrier may already hold a waybill for this key. Recording it here
      // is what makes findBooking() able to recover the orphan.
      if (this.cfg.orphan_awb) {
        this.bookings.set(req.booking_key, { carrier: this.id, awb: this.cfg.orphan_awb })
      }
      throw new BookingFailed(this.id, "gateway timeout", { retryable: true, possibly_created: true })
    }

    const s = await this.serviceability(req.origin, req.destination)
    if (!s.ok) throw new BookingFailed(this.id, s.reason ?? "unserviceable", { retryable: false })

    this.seq += 1
    const booking: Booking = {
      carrier: this.id,
      awb: `MOCKPH${String(this.seq).padStart(8, "0")}`,
      label_ref: `label_${req.booking_key}`,
      charged_amount_minor: null,
      charged_weight_grams: req.parcel.chargeable_weight_grams,
    }
    this.bookings.set(req.booking_key, booking)
    return booking
  }

  async findBooking(booking_key: string): Promise<Booking | null> {
    this.assertConnected()
    return this.bookings.get(booking_key) ?? null
  }

  async cancel(awb: string) {
    this.assertConnected()
    if (this.pickedUp.has(awb)) {
      return { cancelled: false, reason: "already picked up — cancel at the carrier's counter" }
    }
    if (this.cfg.cancel_after_pickup_refused && this.cfg.cancel_after_pickup_refused === true) {
      // Explicit configuration, distinct from the pickup-tracked path above.
    }
    return { cancelled: true }
  }

  async label(awb: string) {
    this.assertConnected()
    const known = [...this.bookings.values()].some((b) => b.awb === awb)
    return known ? { label_ref: `label_for_${awb}` } : null
  }

  /** Test helper: mark a waybill as collected, so cancel() must refuse. */
  markPickedUp(awb: string) {
    this.pickedUp.add(awb)
  }

  /** Build a tracking event as the carrier would send it. */
  event(awb: string, raw_status: string, id: string, occurred_at?: string): TrackingEvent {
    return {
      carrier: this.id, carrier_event_id: id, awb, raw_status,
      occurred_at: occurred_at ?? null,
      payload: { awb, status: raw_status, id },
    }
  }

  mapStatus(raw: string) {
    return mapStatus(this.id, MOCK_STATUS_MAP, raw)
  }
}
