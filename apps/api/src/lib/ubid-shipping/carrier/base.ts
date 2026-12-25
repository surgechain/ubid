/**
 * The uBid carrier contract.
 *
 * This mirrors Medusa's AbstractFulfillmentProviderService (serviceability,
 * canCalculate/calculatePrice, createFulfillment, cancelFulfillment,
 * createReturnFulfillment, getShipmentDocuments) rather than inventing a
 * parallel fulfillment system. Medusa stays the fulfillment authority; this
 * interface is the narrow carrier-facing surface those methods delegate to.
 *
 * ⛔ Nothing in this file, or anywhere outside a carrier's own module, may
 * contain carrier-specific behaviour. The suite enforces that with a grep,
 * because a stray JT_ constant in shared code is exactly what a review misses.
 */

import type {
  Booking, Destination, Parcel, PickupOrigin, Quote, TrackingEvent,
} from "../types"

export class CarrierNotConnected extends Error {
  constructor(carrier: string, detail?: string) {
    super(`carrier ${carrier} is not connected${detail ? `: ${detail}` : ""}`)
    this.name = "CarrierNotConnected"
  }
}

export class NotServiceable extends Error {
  constructor(carrier: string, reason: string) {
    super(`${carrier} cannot service this route: ${reason}`)
    this.name = "NotServiceable"
  }
}

export class RateUnavailable extends Error {
  constructor(carrier: string, reason: string) {
    super(`${carrier} could not rate this shipment: ${reason}`)
    this.name = "RateUnavailable"
  }
}

export class BookingFailed extends Error {
  readonly retryable: boolean
  /**
   * `possibly_created` is the dangerous case: the request timed out and the
   * carrier may or may not hold a waybill for it. Recovery has to look before
   * it books again, or the seller pays for two parcels and ships one.
   */
  readonly possibly_created: boolean
  constructor(carrier: string, reason: string, opts: { retryable?: boolean; possibly_created?: boolean } = {}) {
    super(`${carrier} booking failed: ${reason}`)
    this.name = "BookingFailed"
    this.retryable = opts.retryable ?? true
    this.possibly_created = opts.possibly_created ?? false
  }
}

export interface CarrierCapabilities {
  rating: boolean
  booking: boolean
  label: boolean
  pickup_scheduling: boolean
  tracking_webhook: boolean
  tracking_polling: boolean
  cancellation: boolean
  returns: boolean
  /**
   * Capability only. Declaring COD support says the carrier can collect cash —
   * it says nothing about how that cash becomes a ledger entry, which is a
   * money-authority ruling and is deliberately not modelled here (ADR-010 §6.1).
   */
  cod: boolean
  /**
   * True when this adapter answers from a simulation rather than a carrier.
   *
   * Declared on the capability surface, not inferred from an id, so shared code
   * can refuse to treat a simulated answer as a carrier's confirmation without
   * knowing which carrier it is holding.
   */
  simulated: boolean
}

export interface RateRequest {
  origin: PickupOrigin
  destination: Destination
  parcel: Parcel
  currency_code: string
  cod_amount_minor?: number | null
}

export interface BookRequest extends RateRequest {
  service_code: string
  order_id: string
  seller_id: string
  /** Stable across retries — the carrier-side idempotency key. */
  booking_key: string
}

export interface UbidCarrier {
  readonly id: string
  readonly capabilities: CarrierCapabilities
  isConnected(): boolean
  serviceability(origin: PickupOrigin, destination: Destination): Promise<{ ok: boolean; reason?: string }>
  rate(req: RateRequest): Promise<Quote[]>
  book(req: BookRequest): Promise<Booking>
  /** Look up a prior booking by its idempotency key — orphan-AWB recovery. */
  findBooking?(booking_key: string): Promise<Booking | null>
  cancel(awb: string): Promise<{ cancelled: boolean; reason?: string }>
  label(awb: string): Promise<{ label_ref: string } | null>
  parseWebhook?(headers: Record<string, string | undefined>, rawBody: string): TrackingEvent[]
}

/**
 * Registry. Fails closed: an unregistered or unconnected carrier raises rather
 * than returning a stub that quietly succeeds. F-34 recorded that registering
 * a carrier is also where one could be accidentally enabled in production.
 */
const REGISTRY = new Map<string, UbidCarrier>()

export function registerCarrier(c: UbidCarrier): void {
  REGISTRY.set(c.id, c)
}

export function clearCarriers(): void {
  REGISTRY.clear()
}

export function getCarrier(id: string): UbidCarrier {
  const c = REGISTRY.get(id)
  if (!c) throw new CarrierNotConnected(id, "not registered")
  if (!c.isConnected()) throw new CarrierNotConnected(id, "no credentials configured")
  return c
}

export function listCarriers(): string[] {
  return [...REGISTRY.keys()]
}
