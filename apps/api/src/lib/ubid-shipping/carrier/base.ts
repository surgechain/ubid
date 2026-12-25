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

import { assertMeasuredParcel } from "../measured-parcel"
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

/**
 * F-30 · The measurement gate, at the only door that leads to a carrier.
 *
 * 🔑 Every route to a carrier — the fulfillment provider's `calculatePrice`,
 * `bookShipment`, `quoteShipment`, serviceability verification — resolves its
 * carrier through `getCarrier`. Putting the check in any one of those callers
 * leaves the other three open, and `calculatePrice` in particular takes its
 * parcel straight off a caller-supplied context object. So the facade wraps
 * `rate` and `book`, the two methods that commit uBid to a price or a waybill,
 * and refuses a parcel that has not been through the F-30 gate.
 *
 * Everything else delegates untouched: this adds a precondition, it does not
 * change what a connected carrier does.
 */
export function gateUnmeasuredParcels(c: UbidCarrier): UbidCarrier {
  const gated: UbidCarrier = {
    get id() { return c.id },
    get capabilities() { return c.capabilities },
    isConnected: () => c.isConnected(),
    serviceability: (origin, destination) => c.serviceability(origin, destination),
    // `async` is load-bearing: both methods are declared to return a promise,
    // and a synchronous throw from one of them escapes a caller's `.catch()`.
    rate: async (req) => {
      assertMeasuredParcel(c.id, req.parcel)
      return c.rate(req)
    },
    book: async (req) => {
      // The seller is known at booking, so the attestation's owner is checked
      // too: seller A's measurements must never price seller B's parcel.
      assertMeasuredParcel(c.id, req.parcel, req.seller_id)
      return c.book(req)
    },
    cancel: (awb) => c.cancel(awb),
    label: (awb) => c.label(awb),
  }
  if (c.findBooking) gated.findBooking = (key) => c.findBooking!(key)
  if (c.parseWebhook) gated.parseWebhook = (headers, body) => c.parseWebhook!(headers, body)
  return gated
}

export function getCarrier(id: string): UbidCarrier {
  const c = REGISTRY.get(id)
  if (!c) throw new CarrierNotConnected(id, "not registered")
  if (!c.isConnected()) throw new CarrierNotConnected(id, "no credentials configured")
  return gateUnmeasuredParcels(c)
}

export function listCarriers(): string[] {
  return [...REGISTRY.keys()]
}
