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

import {
  AbstractFulfillmentProviderService, ContainerRegistrationKeys,
} from "@medusajs/framework/utils"

import {
  bookShipment, cancelShipment, shipmentIdByAwb,
} from "../../../lib/ubid-shipping/booking"
import {
  CarrierNotConnected, getCarrier, listCarriers, NotServiceable,
} from "../../../lib/ubid-shipping/carrier/base"
import {
  assertDestinationUsable, validateDestination,
} from "../../../lib/ubid-shipping/origin"
import {
  parcelForSellerShipment, sellerShipmentFromLines, ShipmentItemsUnresolved,
  shipmentItemsForFulfillment,
  type FulfillmentLineRef, type OrderLineRef, type ShipmentItem,
  type ShipmentLineRef,
} from "../../../lib/ubid-shipping/quote"
import { originForBooking } from "../../../lib/ubid-shipping/repo"
import type {
  Destination, PickupOrigin, SqlRunner,
} from "../../../lib/ubid-shipping/types"

type ProviderOptions = {
  /** The uBid carrier id this provider instance fronts. */
  carrier?: string
}

type ResolvableContainer = { resolve: (key: string) => unknown }

/**
 * What a booking needs that Medusa does not already hold in its own shape.
 *
 * Carried on the fulfillment's `data`. Note what is NOT here: the origin and
 * its serviceability, the seller, the order, the destination — and, since the
 * F-30 gate was made real, the PARCEL. Those are read from the database or the
 * order, because a caller able to supply `SERVICEABLE` would walk straight past
 * the F-31 gate, a caller able to supply a seller id could book on somebody
 * else's verified origin, and a caller able to supply a parcel could understate
 * the weight — which is a quote the carrier will not honour and a difference
 * somebody eats at pickup.
 */
type BookingData = {
  // Deliberately absent: the seller, the order, the destination and the parcel.
  // All four are derived from the ORDER or from the seller's own rows, because
  // `data` originates in the buyer's checkout selection. The origin and its
  // serviceability are absent for the same reason, stated above.
  ubid_pickup_address_id?: string | null
  ubid_quoted_amount_minor?: number | null
  ubid_quote_is_fallback?: boolean
  service_code?: string
  currency_code?: string
}

/**
 * Medusa's address shape, as an order carries it.
 *
 * ⚠️ It has no barangay. The PH hierarchy is four levels and Medusa's address
 * is three, so an order address can be complete by Medusa's rules and still not
 * be routable by a PH courier. `address_2` is NOT silently treated as the
 * barangay — a guess there is a parcel delivered to the wrong street.
 */
type OrderAddress = {
  first_name?: string | null
  last_name?: string | null
  phone?: string | null
  address_1?: string | null
  city?: string | null
  province?: string | null
  postal_code?: string | null
  country_code?: string | null
  metadata?: Record<string, unknown> | null
}

/**
 * ⛔ THE TWO ADDRESS LEVELS MEDUSA CANNOT HOLD, AND WHAT READING THEM FROM
 * METADATA IS AND IS NOT WORTH.
 *
 * Medusa's address is three levels (country / province / city) and the PH
 * hierarchy is four (region / province / city or municipality / barangay). The
 * region and the barangay therefore have nowhere to live in the address table,
 * and they are read from `address.metadata` — which is a free-form JSONB bag
 * written by whatever created the address.
 *
 * Stated plainly, so nothing downstream mistakes this for verification:
 *
 *   What the checks below establish: that a value is PRESENT, is a string
 *   rather than a number or an object silently coerced to one, is not blank,
 *   carries no control characters, and is short enough to print on a label.
 *
 *   What they do not and cannot establish: that "Barangay Lahug" is a real
 *   barangay, that it lies in Cebu City, or that anyone but the buyer ever
 *   typed it. There is no PSGC dataset in this repository — the only PH
 *   geography it holds is the 77 ISO 3166-2:PH province names behind
 *   `scripts/ph-supply/provinces.ts`, which covers neither level in question —
 *   so a membership check here would be an allow-list of our own invention,
 *   exactly the thing `verification.ts` already refuses to accept as proof.
 *
 * ⚠️ So A CHECKOUT CHANGE IS STILL OWED. Shape is not a source: these fields
 * belong in the checkout as first-class, required inputs — ideally selected
 * from PSGC reference data so the barangay is chosen under its city rather than
 * typed — and metadata is where they are read from until that exists. The
 * checks below make a malformed value a NAMED refusal instead of a silent "",
 * which is a better failure, not a verified address.
 */
const MAX_ADDRESS_FIELD_CHARS = 120

/**
 * Read one metadata-sourced address level.
 *
 * An absent value returns "" and is named by `validateDestination` as the
 * missing field it is. A value that is PRESENT but unusable is reported as its
 * own problem instead: `{ barangay: 1427 }` coerced to "" was indistinguishable
 * from no barangay at all, so an operator was told the buyer left a field blank
 * when in fact the checkout wrote the wrong type into it.
 */
const metadataAddressLevel = (
  metadata: Record<string, unknown> | null | undefined,
  key: "region" | "barangay"
): { value: string; problem?: string } => {
  const raw = metadata?.[key]
  if (raw === undefined || raw === null) return { value: "" }
  if (typeof raw !== "string") {
    return {
      value: "",
      problem:
        `destination.${key} (the order address metadata holds a ` +
        `${Array.isArray(raw) ? "list" : typeof raw}, not a name)`,
    }
  }
  // Checked by code point rather than by a control-character regex: a label is
  // printed from this, and a newline or a NUL in an address line is a corrupt
  // waybill, not a cosmetic issue.
  const controlled = [...raw].some((ch) => {
    const code = ch.codePointAt(0) ?? 0
    return code < 0x20 || code === 0x7f
  })
  if (controlled) {
    return {
      value: "",
      problem: `destination.${key} (control characters in the order address metadata)`,
    }
  }
  const value = raw.trim().replace(/\s+/g, " ")
  if (value.length === 0) return { value: "" }
  if (value.length > MAX_ADDRESS_FIELD_CHARS) {
    return {
      value: "",
      problem:
        `destination.${key} (${value.length} characters; a courier label ` +
        `carries at most ${MAX_ADDRESS_FIELD_CHARS})`,
    }
  }
  return { value }
}

/**
 * Derive a destination from the order's own shipping address.
 *
 * The region and the barangay are read from address metadata, where the
 * checkout that captured them puts them, and from nowhere else — see the
 * refusal-to-pretend above for exactly how much that is worth. A derived
 * destination that fails `validateDestination`, or whose metadata holds
 * something that is not an address line, is returned as `null` so the caller
 * refuses and names what is wrong, rather than booking against a half-address.
 */
export const destinationFromOrderAddress = (
  address: OrderAddress | null | undefined
): { destination: Destination | null; missing: string[] } => {
  if (!address) return { destination: null, missing: ["destination"] }

  const region = metadataAddressLevel(address.metadata, "region")
  const barangay = metadataAddressLevel(address.metadata, "barangay")
  const malformed = [region.problem, barangay.problem].filter(
    (p): p is string => p !== undefined
  )

  const candidate: Destination = {
    country_code: (address.country_code ?? "ph").toLowerCase(),
    region: region.value,
    province: address.province ?? "",
    city_municipality: address.city ?? "",
    barangay: barangay.value,
    street_address: address.address_1 ?? "",
    postal_code: address.postal_code ?? "",
    contact_name: [address.first_name, address.last_name].filter(Boolean).join(" "),
    contact_phone: address.phone ?? "",
  }
  const v = validateDestination(candidate)
  if (!v.ok || malformed.length > 0) {
    // A field reported as malformed is not ALSO reported as missing: it was
    // present, and telling an operator both is telling them one thing twice.
    const blamed = new Set(malformed.map((p) => p.split(" ")[0]))
    return {
      destination: null,
      missing: [
        ...malformed,
        ...v.missing
          .map((f) => `destination.${f}`)
          .filter((f) => !blamed.has(f)),
      ],
    }
  }
  return { destination: candidate, missing: [] }
}

export class FulfillmentContextMissing extends Error {
  readonly missing: string[]
  constructor(missing: string[]) {
    super(`ubid-carrier: cannot book a shipment without ${missing.join(", ")}`)
    this.name = "FulfillmentContextMissing"
    this.missing = missing
  }
}

export class UbidCarrierFulfillmentService extends AbstractFulfillmentProviderService {
  static identifier = "ubid-carrier"

  protected readonly carrierId: string
  protected readonly container: ResolvableContainer | null

  constructor(container: unknown, options: ProviderOptions = {}) {
    super()
    const c = container as Partial<ResolvableContainer> | null | undefined
    this.container = typeof c?.resolve === "function" ? (c as ResolvableContainer) : null
    this.carrierId = options.carrier ?? "unconfigured"
  }

  /**
   * The database connection a booking writes through.
   *
   * Refused rather than defaulted: without it `bookShipment` cannot hold the
   * idempotency key, and a booking with no durable row is the orphan-waybill
   * case this lane exists to prevent.
   */
  private connection(): SqlRunner {
    if (!this.container) {
      throw new FulfillmentContextMissing(["a resolvable container"])
    }
    const knex = this.container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    if (!knex) throw new FulfillmentContextMissing(["a database connection"])
    return knex as SqlRunner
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
    // Strip the booking keys before they are persisted onto the shipping
    // method. They are derived from the order at fulfillment time, so anything
    // arriving here under those names came from the caller and must not be
    // allowed to shadow the derived values later.
    const cleaned: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(data)) {
      if (!key.startsWith("ubid_")) {
        cleaned[key] = value
      }
    }
    return cleaned
  }

  async canCalculate(): Promise<boolean> {
    // Live rating is only claimed when a connected carrier says it can rate.
    try {
      return this.carrier().capabilities.rating
    } catch {
      return false
    }
  }

  /**
   * Rate the parcel.
   *
   * 🔑🔑 The parcel is REBUILT from the seller's own measurement rows, from the
   * cart's items, every time. It is not read from `context`, and a parcel that
   * arrives there is ignored.
   *
   * That is not tidiness. Medusa delivers this context as JSON — it comes off
   * `/store/shipping-options/:id/calculate` — and the F-30 attestation is a
   * module-private Symbol, which no JSON ever carries. So a context parcel
   * could never be rated anyway (the gate in `carrier.rate` refuses it), and
   * trusting one would mean trusting a weight a buyer's request chose. Reading
   * the measurements here instead is what makes carrier-rated pricing possible
   * for a correctly measured variant AND impossible for anything else.
   */
  async calculatePrice(
    optionData: Record<string, unknown>,
    data: Record<string, unknown>,
    context: Record<string, unknown>
  ) {
    // Fail closed first: F-34 refuses an unconnected carrier before a
    // connection is resolved or a measurement row is read.
    const carrier = this.carrier()
    const ctx = context as {
      ubid_origin?: PickupOrigin
      ubid_destination?: Destination
      /** The cart's own lines. Identifiers, never measurements. */
      items?: ShipmentLineRef[] | null
      /** Narrows a multi-seller cart. It cannot make a line a seller's. */
      ubid_seller_id?: string | null
      seller_id?: string | null
      currency_code?: string
    }

    if (!ctx.ubid_origin || !ctx.ubid_destination) {
      // Refusing beats guessing: a default origin or destination here would
      // produce a price for a route nobody named, and the measured parcel this
      // rate is built on cannot be assembled without them either.
      throw new Error(
        "ubid-carrier: cannot rate without an origin and a destination; the " +
          "measured parcel itself is read from the seller's stored measurements"
      )
    }

    // 🔑 The EXPLICIT destination path. This context arrives as JSON off
    // `/store/shipping-options/:id/calculate`, so the `Destination` annotation
    // above is a claim the caller makes, not one the type system checked: a
    // body with `{ ubid_destination: { country_code: "ph" } }` satisfies it at
    // runtime. Presence was all this asked for, which meant a route with no
    // barangay and no region could be priced — and a buyer who is quoted ₱145
    // for a route no courier can complete has been given a number that the
    // booking gate will later refuse, after they have paid.
    assertDestinationUsable(ctx.ubid_destination)

    // Who and what — from the cart. How heavy — from the database, below.
    const shipment = sellerShipmentFromLines(ctx.items, {
      seller_id: ctx.ubid_seller_id ?? ctx.seller_id,
    })

    const knex = this.connection()
    const parcel = await parcelForSellerShipment(knex, {
      seller_id: shipment.seller_id,
      items: shipment.items,
    })

    const quotes = await carrier.rate({
      origin: ctx.ubid_origin,
      destination: ctx.ubid_destination,
      parcel,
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

  /**
   * Book the parcel.
   *
   * Everything load-bearing lives in lib/ubid-shipping/booking.ts — the
   * idempotency key derived from (order, seller, fulfillment), the F-31 origin
   * gate ahead of any write, and orphan-waybill recovery on a timed-out
   * booking. This method does not re-implement any of it; it resolves the
   * context and delegates, so a retry through Medusa collides on the same key
   * instead of buying a second waybill.
   */
  async createFulfillment(
    data: Record<string, unknown>,
    items: unknown[],
    order: unknown,
    fulfillment: Record<string, unknown>
  ) {
    // Fail closed first: an unconnected carrier refuses before a connection is
    // resolved, a row is read, or an origin is looked at.
    const carrier = this.carrier()

    const ctx = data as BookingData
    const ord = (order ?? {}) as {
      id?: string
      currency_code?: string
      seller_id?: string
      shipping_address?: OrderAddress | null
      items?: OrderLineRef[] | null
    }
    // 🔑🔑 `data` is the shipping method's data, which originates in the
    // BUYER's checkout selection — it is caller-chosen, not trusted input.
    // Whose shipment this is, which order it belongs to and where it goes are
    // therefore taken from the ORDER only. Letting `data` win here would let a
    // caller book against another seller's verified origin, occupy a victim's
    // (order_id, seller_id) idempotency key so the victim's own fulfillment
    // returns the attacker's waybill, and redirect the parcel.
    const seller_id = ord.seller_id
    const order_id = ord.id
    // 🔑 Medusa fulfils partially: one seller's order can become several
    // parcels, each its own fulfillment. The fulfillment therefore scopes the
    // idempotency key, and it is read from the fulfillment Medusa created
    // before calling here — never from `data`, which cannot distinguish them.
    const fulfillment_id = (fulfillment as { id?: string } | null | undefined)?.id
    const service_code = ctx.service_code
    const currency_code = ord.currency_code ?? ctx.currency_code

    // The destination is the order's own address. There is no caller-supplied
    // override, for the same reason the parcel has no fallback: an address or
    // a weight nobody verified produces a shipment the carrier will not honour.
    const derived = destinationFromOrderAddress(ord.shipping_address)

    // 🔑 WHICH variants this parcel contains, joined from the fulfillment's own
    // items and the order's lines. Not the weight — that is read from the
    // seller's measurement rows below, once the origin gate has run.
    let shipmentItems: ShipmentItem[] | null = null
    const itemProblems: string[] = []
    try {
      shipmentItems = shipmentItemsForFulfillment(
        items as FulfillmentLineRef[] | null | undefined,
        ord.items
      )
    } catch (e) {
      if (!(e instanceof ShipmentItemsUnresolved)) throw e
      itemProblems.push(...e.missing)
    }

    const missing: string[] = []
    if (!seller_id) missing.push("a seller")
    if (!order_id) missing.push("an order")
    if (!fulfillment_id) missing.push("a fulfillment id")
    if (!service_code) missing.push("a service code")
    if (!derived.destination) {
      missing.push(derived.missing.length > 0 ? derived.missing.join(", ") : "a destination")
    }
    if (!shipmentItems) {
      // Named as the parcel, because that is what cannot be built: the weight
      // is no longer something a caller can hand over in its place.
      missing.push(
        `the items a measured parcel is built from (${itemProblems.join(", ")})`
      )
    }
    if (!currency_code) missing.push("a currency")
    if (missing.length > 0) throw new FulfillmentContextMissing(missing)

    const knex = this.connection()

    // 🔑 The origin and its serviceability come from the seller's own stored
    // address, never from the request. This is what makes assertOriginUsable a
    // gate rather than a formality.
    const origin = await originForBooking(knex, seller_id!, ctx.ubid_pickup_address_id)

    // 🔑🔑 The parcel, rebuilt from THIS seller's own measurements. `data`
    // reaches here as JSON out of a JSONB column, so a parcel on it could never
    // carry the F-30 attestation and could never be rated or booked — and
    // trusting its numbers would mean booking a weight the buyer's checkout
    // selection chose. An unmeasured variant refuses here, before a waybill is
    // bought, and nothing falls back to `product_variant` or to the unsourced
    // seed weights on `product`.
    const parcel = await parcelForSellerShipment(knex, {
      seller_id: seller_id!,
      items: shipmentItems!,
    })

    const { shipment_id, booking, recovered } = await bookShipment(knex, {
      order_id: order_id!,
      seller_id: seller_id!,
      fulfillment_id: fulfillment_id!,
      carrier_id: carrier.id,
      service_code: service_code!,
      origin: origin.origin,
      origin_serviceability: origin.serviceability,
      origin_reason: origin.reason,
      destination: derived.destination!,
      parcel,
      currency_code: currency_code!,
      quoted_amount_minor: ctx.ubid_quoted_amount_minor ?? null,
      quote_is_fallback: ctx.ubid_quote_is_fallback ?? false,
      pickup_address_id: origin.pickup_address_id,
    })

    // Anything the caller sent under `ubid_parcel` is dropped rather than
    // echoed back onto the fulfillment: it played no part in this booking, and
    // a stored parcel that did not price the shipment is a number support would
    // later read as the one the carrier agreed to.
    const { ubid_parcel: _ignored, ...echoed } = data as Record<string, unknown>

    return {
      data: {
        ...echoed,
        ubid_shipment_id: shipment_id,
        carrier: booking.carrier,
        awb: booking.awb,
        label_ref: booking.label_ref ?? null,
        // True when the waybill was recovered from a timed-out attempt rather
        // than created now. Surfaced because it changes what support sees.
        recovered_orphan_waybill: recovered,
      },
      labels: [{
        tracking_number: booking.awb,
        tracking_url: "",
        label_url: booking.label_ref ?? "",
      }],
    }
  }

  /**
   * Cancel the parcel — at the carrier AND in uBid's own row.
   *
   * 🔑 Cancelling only at the carrier is the defect this guards. Medusa runs
   * this as workflow compensation, so it is the FAILURE path: the waybill dies
   * at the courier while `ubid_shipment` still reads BOOKED and still holds the
   * idempotency key. The next attempt then collides on that key and is handed
   * the cancelled waybill as though it were live — a parcel shipped against an
   * AWB no courier will collect. So the row is moved with it, through
   * `cancelShipment`, which is also the one place that knows a cancel after
   * pickup must be refused rather than recorded.
   */
  async cancelFulfillment(data: Record<string, unknown>) {
    // Fail closed first, before a connection is resolved or a row is touched.
    const carrier = this.carrier()
    const d = data as { awb?: string; ubid_shipment_id?: string }
    // Nothing was ever booked through this provider: no waybill to cancel and
    // no row to move. A database is not needed to say so.
    if (!d.awb && !d.ubid_shipment_id) return data

    // An id written by `createFulfillment`; or, for a waybill booked before
    // that data was carried, the row the AWB itself belongs to. Either way the
    // cancellation reaches the row, and `cancelShipment` calls the carrier.
    const knex = this.connection()
    const shipment_id = d.ubid_shipment_id
      ?? (d.awb ? await shipmentIdByAwb(knex, carrier.id, d.awb) : null)

    if (shipment_id) {
      const res = await cancelShipment(knex, shipment_id)
      if (!res.cancelled) {
        throw new Error(`ubid-carrier: ${res.reason ?? "carrier refused the cancellation"}`)
      }
      return data
    }

    // No row anywhere. The waybill is still real, so it is still cancelled —
    // there is simply no state of ours left to move with it.
    if (!d.awb) return data
    const res = await carrier.cancel(d.awb)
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
