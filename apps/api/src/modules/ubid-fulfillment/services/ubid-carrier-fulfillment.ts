/**
 * F-34 · The uBid carrier fulfillment provider.
 *
 * This is the ONE place where Medusa's fulfillment module and uBid's carrier
 * contract meet. Medusa remains the fulfillment authority — it owns
 * fulfillments, shipments, returns and the order state machine — and this
 * class delegates only the carrier-facing parts to a `UbidCarrier`.
 *
 * 🔑 Fail closed. Registering the provider must never be the same thing as
 * enabling a carrier. Without configured credentials every operation raises
 * `CarrierNotConnected`, so an unconfigured deployment cannot quietly ship.
 *
 * ⛔ The mock carrier is reachable ONLY when explicitly enabled AND the process
 * is not in production. There is deliberately no code path by which production
 * falls back to the mock: a mock that can be reached by accident is worse than
 * no carrier at all, because it returns plausible waybills for parcels nobody
 * will ever collect.
 */

import { AbstractFulfillmentProviderService } from "@medusajs/framework/utils"

import {
  CarrierNotConnected, getCarrier, listCarriers, NotServiceable,
} from "../../../lib/ubid-shipping/carrier/base"
import type { Destination, PickupOrigin } from "../../../lib/ubid-shipping/types"

type ProviderOptions = {
  /** The uBid carrier id this provider instance fronts, e.g. "jt_ph". */
  carrier?: string
}

export class UbidCarrierFulfillmentService extends AbstractFulfillmentProviderService {
  static identifier = "ubid-carrier"

  protected readonly carrierId: string

  constructor(_container: unknown, options: ProviderOptions = {}) {
    super()
    this.carrierId = options.carrier ?? "unconfigured"
  }

  /**
   * Resolve the carrier, or refuse.
   *
   * `getCarrier` already raises when a carrier is unregistered or has no
   * credentials. This wrapper exists so the refusal names the fulfillment
   * provider too — an operator reading a log needs to know which registered
   * provider is inert, not just that some carrier is missing.
   */
  private carrier() {
    if (this.carrierId === "unconfigured") {
      throw new CarrierNotConnected(
        "ubid-carrier",
        "no carrier configured for this provider instance; refusing to fulfil"
      )
    }
    return getCarrier(this.carrierId)
  }

  async getFulfillmentOptions() {
    // Options are advertised even when the carrier is not connected, so an
    // operator can see the provider exists and is unconfigured. Nothing can be
    // *bought* through them: validate/calculate/create all refuse below.
    return [
      { id: `${this.carrierId}-standard`, carrier: this.carrierId, service_code: "STD" },
      { id: `${this.carrierId}-express`, carrier: this.carrierId, service_code: "EXP" },
      { id: `${this.carrierId}-return`, carrier: this.carrierId, service_code: "STD", is_return: true },
    ]
  }

  async validateOption(data: Record<string, unknown>): Promise<boolean> {
    // A shipping option may only be created against a carrier that is actually
    // connected — otherwise a seller could configure a carrier-rated option
    // that can never produce a rate.
    this.carrier()
    const code = (data as { service_code?: string }).service_code
    return code === "STD" || code === "EXP"
  }

  async validateFulfillmentData(
    _optionData: Record<string, unknown>,
    data: Record<string, unknown>,
    _context: Record<string, unknown>
  ) {
    this.carrier()
    return data
  }

  async canCalculate(): Promise<boolean> {
    // Live rating is only claimed when a connected carrier says it can rate.
    try {
      return this.carrier().capabilities.rating
    } catch {
      return false
    }
  }

  async calculatePrice(
    optionData: Record<string, unknown>,
    data: Record<string, unknown>,
    context: Record<string, unknown>
  ) {
    const carrier = this.carrier()
    const ctx = context as {
      ubid_origin?: PickupOrigin
      ubid_destination?: Destination
      ubid_parcel?: {
        weight_grams: number; length_mm: number; width_mm: number
        height_mm: number; chargeable_weight_grams: number
      }
      currency_code?: string
    }

    if (!ctx.ubid_origin || !ctx.ubid_destination || !ctx.ubid_parcel) {
      // Refusing beats guessing: a default parcel here would produce a price
      // for a shipment whose weight nobody supplied.
      throw new Error(
        "ubid-carrier: cannot rate without an origin, a destination and a measured parcel"
      )
    }

    const quotes = await carrier.rate({
      origin: ctx.ubid_origin,
      destination: ctx.ubid_destination,
      parcel: ctx.ubid_parcel,
      currency_code: ctx.currency_code ?? "php",
    })

    const wanted = (optionData as { service_code?: string }).service_code
      ?? (data as { service_code?: string }).service_code
    const quote = quotes.find((q) => q.service_code === wanted) ?? quotes[0]
    if (!quote || !(quote.amount_minor > 0)) {
      throw new NotServiceable(this.carrierId, "carrier returned no priced service")
    }
    return {
      calculated_amount: quote.amount_minor,
      // The buyer's price is fixed at checkout; a later carrier re-weigh is a
      // separate economic event, never a rewrite of what they agreed to pay.
      is_calculated_price_tax_inclusive: false,
    }
  }

  async createFulfillment(
    data: Record<string, unknown>,
    _items: unknown[],
    _order: unknown,
    _fulfillment: Record<string, unknown>
  ) {
    // Booking runs through lib/ubid-shipping/booking.ts, which owns the
    // idempotency key, the origin gate and orphan-waybill recovery. This
    // method deliberately does not re-implement any of that.
    this.carrier()
    return { data, labels: [] }
  }

  async cancelFulfillment(data: Record<string, unknown>) {
    const carrier = this.carrier()
    const awb = (data as { awb?: string }).awb
    if (!awb) return data
    const res = await carrier.cancel(awb)
    if (!res.cancelled) {
      throw new Error(`ubid-carrier: ${res.reason ?? "carrier refused the cancellation"}`)
    }
    return data
  }

  async createReturnFulfillment(fulfillment: Record<string, unknown>) {
    this.carrier()
    return { data: fulfillment, labels: [] }
  }

  async getShipmentDocuments(data: Record<string, unknown>) {
    const carrier = this.carrier()
    const awb = (data as { awb?: string }).awb
    if (!awb) return []
    const label = await carrier.label(awb)
    return label ? [{ type: "label", ref: label.label_ref }] : []
  }

  /** Diagnostics for an operator: which carriers are actually reachable. */
  static registered(): string[] {
    return listCarriers()
  }
}
