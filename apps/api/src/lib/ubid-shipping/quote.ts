/**
 * Checkout rating.
 *
 * 🔑 The rule that shapes this file: never quote ₱0 because rating failed.
 * A zero quote looks like free shipping to the buyer and like a live carrier
 * price to everyone downstream, and the loss only surfaces at settlement. When
 * a carrier cannot rate, either an explicitly configured fallback answers —
 * flagged, so nothing downstream mistakes it for a live quote — or checkout
 * refuses with a reason.
 */

import { getCarrier, NotServiceable, RateUnavailable, type RateRequest } from "./carrier/base"
import { SellerMeasurementConflict, UnmeasuredParcel } from "./measured-parcel"
import { validateOrigin } from "./origin"
import { variantShippingForSeller } from "./repo"
import { canPublishForCarrier, combineParcels, toParcel } from "./shippability"
import type {
  Destination, Parcel, PickupOrigin, Quote, SqlRunner, VariantShipping,
} from "./types"

export class NoQuoteAvailable extends Error {
  readonly unserviceable: boolean
  constructor(reason: string, unserviceable = false) {
    super(`no shipping quote available: ${reason}`)
    this.name = "NoQuoteAvailable"
    this.unserviceable = unserviceable
  }
}

export interface FallbackRate {
  service_code: string
  service_name: string
  amount_minor: number
  currency_code: string
  cod_supported?: boolean
}

/**
 * A configured fallback. Deliberately explicit: a fallback that materialises
 * from a default would be indistinguishable from a live rate, which is the
 * failure this whole module is written to avoid.
 */
export const asFallbackQuote = (carrier: string, r: FallbackRate): Quote => {
  if (!Number.isInteger(r.amount_minor) || r.amount_minor <= 0) {
    throw new Error(
      `fallback rate for ${carrier} must be a positive integer minor amount, got ${r.amount_minor}`
    )
  }
  return {
    carrier,
    service_code: r.service_code,
    service_name: `${r.service_name} (estimated)`,
    amount_minor: r.amount_minor,
    currency_code: r.currency_code,
    is_fallback: true,
    cod_supported: r.cod_supported ?? false,
  }
}

export const quoteShipment = async (
  carrier_id: string,
  req: RateRequest,
  opts: { fallback?: FallbackRate | null } = {}
): Promise<Quote[]> => {
  try {
    const carrier = getCarrier(carrier_id)
    const quotes = await carrier.rate(req)
    const usable = quotes.filter((q) => Number.isInteger(q.amount_minor) && q.amount_minor > 0)
    if (usable.length === 0) {
      // A carrier that answers with no priced service has not quoted. Treating
      // that as "free" would be the zero-peso defect wearing a success code.
      throw new RateUnavailable(carrier_id, "carrier returned no priced service")
    }
    return usable
  } catch (e) {
    if (e instanceof NotServiceable) {
      // Unserviceable is a fact about the route, not an outage. A fallback
      // price would promise a delivery no carrier has agreed to make.
      throw new NoQuoteAvailable(e.message, true)
    }
    if (e instanceof UnmeasuredParcel || e instanceof SellerMeasurementConflict) {
      // ⛔ The F-30 gate's refusal is not an outage a fallback can paper over.
      // A fallback is a price for a box whose weight nobody measured — the exact
      // outcome the gate exists to prevent — and it reaches the buyer flagged as
      // an estimate, which reads as "we checked" rather than "we never could".
      throw e
    }
    if (opts.fallback) return [asFallbackQuote(carrier_id, opts.fallback)]
    throw new NoQuoteAvailable(e instanceof Error ? e.message : String(e))
  }
}

/* ── F-30 · the publish-time gate on carrier-rated options ──────────────── */

/**
 * Which shipping options this gate governs.
 *
 * ⛔ Only uBid carrier options. A manual or flat-rate option is a price the
 * seller set and will honour themselves; it needs no parcel, no carrier and no
 * measurement, and 62 existing orders were fulfilled through exactly that path.
 * Gating it would be a regression, not a safety improvement.
 */
export const UBID_CARRIER_PROVIDER_PREFIX = "ubid-carrier"

export interface ShippingOptionRef {
  provider_id?: string | null
  price_type?: string | null
}

export const isCarrierRatedOption = (option: ShippingOptionRef): boolean =>
  typeof option.provider_id === "string" &&
  option.provider_id.startsWith(UBID_CARRIER_PROVIDER_PREFIX)

export interface ShipmentItem {
  variant_id: string
  quantity?: number
}

/* ── What is in this shipment · identifiers only, never measurements ─────── */

/**
 * ⛔ The one thing a caller may still say about a parcel: WHICH variants, and
 * how many. Never how heavy.
 *
 * A variant id is checkable — it is looked up in this seller's own measurement
 * rows and refused when it has none — so letting it arrive from a cart or an
 * order costs nothing. A weight is not checkable against anything, which is why
 * the parcel itself is rebuilt from the database on both the rating and the
 * booking path and can no longer be supplied at all.
 */
export class ShipmentItemsUnresolved extends Error {
  readonly missing: string[]
  constructor(missing: string[]) {
    super(
      `cannot identify the items a measured parcel must be built from: ` +
        `${missing.join(", ")}. The parcel is read from the seller's own ` +
        `measurements, so the items it contains have to be known exactly — a ` +
        `box missing one of its contents is a price for a shipment that does ` +
        `not exist.`
    )
    this.name = "ShipmentItemsUnresolved"
    this.missing = missing
  }
}

/**
 * A thousand units of one variant is a pallet, not a parcel. The cap exists so
 * a malformed quantity cannot ask this module to build a million parcels before
 * anyone notices; past it the shipment is refused, not silently truncated.
 */
const MAX_UNITS_PER_LINE = 1000

/**
 * How many units of a variant a line carries.
 *
 * Medusa quantities travel as BigNumber-ish values — a number, a numeric
 * string, or `{ value }` — so all three are read. Anything that is not a whole
 * positive count returns `null` and the caller refuses: `NaN` silently skipped
 * an item out of the box entirely, which is an under-priced parcel.
 */
const unitCount = (raw: unknown): number | null => {
  const unwrapped =
    typeof raw === "object" && raw !== null && "value" in (raw as object)
      ? (raw as { value: unknown }).value
      : raw
  const n = typeof unwrapped === "string" ? Number(unwrapped) : unwrapped
  if (typeof n !== "number" || !Number.isSafeInteger(n)) return null
  if (n < 1 || n > MAX_UNITS_PER_LINE) return null
  return n
}

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "")

/** A cart line, in the shape Mercur's seller-aware cart query returns it. */
export interface ShipmentLineRef {
  variant_id?: string | null
  variant?: { id?: string | null } | null
  quantity?: unknown
  seller_id?: string | null
  offer?: { seller_id?: string | null } | null
}

/**
 * Whose shipment this is, and what is in it, read off the cart's OWN lines.
 *
 * 🔑 The seller is derived, not accepted. `opts.seller_id` can only NARROW a
 * multi-seller cart to the lines that already say they belong to that seller —
 * naming a seller never makes a line theirs. That matters because the seller id
 * selects which measurement rows are read: a caller who could assert it would
 * be back to pricing seller A's box with seller B's weights, which is the
 * isolation defect wearing different clothes.
 *
 * A line nobody can attribute to a seller is refused rather than dropped. A
 * dropped line is a box missing an item, and a box missing an item prices low.
 */
export const sellerShipmentFromLines = (
  lines: ShipmentLineRef[] | null | undefined,
  opts: { seller_id?: string | null } = {}
): { seller_id: string; items: ShipmentItem[] } => {
  const only = text(opts.seller_id)
  if (!lines || lines.length === 0) {
    throw new ShipmentItemsUnresolved(["the cart items this shipment is made of"])
  }

  const problems: string[] = []
  const items: ShipmentItem[] = []
  const sellers = new Set<string>()

  lines.forEach((line, i) => {
    const variant_id = text(line?.variant_id) || text(line?.variant?.id)
    const owner = text(line?.seller_id) || text(line?.offer?.seller_id)
    const label = variant_id || `item ${i + 1}`
    if (!owner) {
      problems.push(`the seller that offers ${label}`)
      return
    }
    // Another seller's line is legitimately not in this seller's box.
    if (only && owner !== only) return
    if (!variant_id) {
      problems.push(`the variant of item ${i + 1}`)
      return
    }
    const quantity = unitCount(line?.quantity)
    if (quantity === null) {
      problems.push(`a usable quantity for ${variant_id} (got ${String(line?.quantity)})`)
      return
    }
    sellers.add(owner)
    items.push({ variant_id, quantity })
  })

  if (problems.length > 0) throw new ShipmentItemsUnresolved(problems)
  if (items.length === 0) {
    throw new ShipmentItemsUnresolved([
      only
        ? `any item in this cart belonging to seller ${only}`
        : "the cart items this shipment is made of",
    ])
  }
  if (sellers.size > 1) {
    // Per-seller order split means one shipment is one seller's parcel. A
    // combined box would be rated against one seller's measurements and
    // collected from one seller's address, whoever else is in it.
    throw new ShipmentItemsUnresolved([
      `one seller for this shipment — these items belong to ` +
        `${[...sellers].sort().join(", ")}`,
    ])
  }
  return { seller_id: [...sellers][0], items }
}

/** A fulfillment item, as Medusa hands it to a fulfillment provider. */
export interface FulfillmentLineRef {
  line_item_id?: string | null
  variant_id?: string | null
  quantity?: unknown
}

/** An order line, as the order carries it. */
export interface OrderLineRef {
  id?: string | null
  variant_id?: string | null
  variant?: { id?: string | null } | null
}

/**
 * What THIS fulfillment puts in the box.
 *
 * 🔑 Medusa's fulfillment items name a `line_item_id`, not a variant — the
 * variant lives on the order. So the two are joined here, and the result is
 * scoped to the fulfillment rather than to the order: one seller's order can
 * become several parcels, and a parcel rated on the whole order's weight is
 * wrong for every one of them.
 *
 * ⚠️ One line item yields one fulfillment row per reserved inventory item, all
 * describing the SAME physical units. Summing them would count one pair of
 * shoes twice, so the rows for a line item are collapsed to the largest — the
 * same bias the rest of this lane takes, where over-estimating a parcel costs
 * pesos and under-estimating costs a failed pickup.
 */
export const shipmentItemsForFulfillment = (
  fulfillmentItems: FulfillmentLineRef[] | null | undefined,
  orderItems: OrderLineRef[] | null | undefined
): ShipmentItem[] => {
  if (!fulfillmentItems || fulfillmentItems.length === 0) {
    throw new ShipmentItemsUnresolved(["the items this fulfillment ships"])
  }

  const variantOfLineItem = new Map<string, string>()
  for (const o of orderItems ?? []) {
    const id = text(o?.id)
    const variant_id = text(o?.variant_id) || text(o?.variant?.id)
    if (id && variant_id) variantOfLineItem.set(id, variant_id)
  }

  const problems: string[] = []
  const order: string[] = []
  const byLine = new Map<string, { variant_id: string; quantity: number }>()

  fulfillmentItems.forEach((item, i) => {
    const line_item_id = text(item?.line_item_id)
    const variant_id =
      text(item?.variant_id) ||
      (line_item_id ? variantOfLineItem.get(line_item_id) ?? "" : "")
    if (!variant_id) {
      // The order did not carry the line this fulfillment names. Guessing a
      // variant here would guess a weight one step later.
      problems.push(
        `the variant of ${line_item_id ? `line item ${line_item_id}` : `item ${i + 1}`}`
      )
      return
    }
    const quantity = unitCount(item?.quantity)
    if (quantity === null) {
      problems.push(`a usable quantity for ${variant_id} (got ${String(item?.quantity)})`)
      return
    }
    const key = line_item_id || `#${i}`
    const seen = byLine.get(key)
    if (!seen) {
      order.push(key)
      byLine.set(key, { variant_id, quantity })
      return
    }
    if (seen.variant_id !== variant_id) {
      problems.push(`one variant for line item ${key}`)
      return
    }
    seen.quantity = Math.max(seen.quantity, quantity)
  })

  if (problems.length > 0) throw new ShipmentItemsUnresolved(problems)
  return order.map((key) => byLine.get(key)!)
}

export class VariantNotMeasured extends Error {
  readonly seller_id: string
  readonly blocked: Array<{ variant_id: string; missing: string[]; reason: string }>
  constructor(
    seller_id: string,
    blocked: Array<{ variant_id: string; missing: string[]; reason: string }>
  ) {
    super(
      `seller ${seller_id} cannot sell through a carrier-rated shipping option: ` +
        blocked.map((b) => `${b.variant_id} (${b.reason})`).join("; ") +
        `. A carrier prices on chargeable weight, and a weight nobody measured ` +
        `produces a quote the carrier will not honour.`
    )
    this.name = "VariantNotMeasured"
    this.seller_id = seller_id
    this.blocked = blocked
  }
}

/**
 * The parcel a carrier may rate for one seller's shipment, built from that
 * seller's OWN stored measurements and from nothing else.
 *
 * 🔑 What this deliberately does not do: fall back to `product_variant`, or to
 * the 50 unsourced seed weights on `product`, or to another seller's row for
 * the same variant. Each of those would produce a parcel, and a parcel is a
 * price. A missing measurement is a refusal.
 */
export const parcelForSellerShipment = async (
  knex: SqlRunner,
  input: { seller_id: string; items: ShipmentItem[]; divisor?: number }
): Promise<Parcel> => {
  if (!input.seller_id) {
    throw new VariantNotMeasured("", [{
      variant_id: "*", missing: [],
      reason: "no seller — a measurement with no owner is the isolation defect itself",
    }])
  }
  if (input.items.length === 0) {
    throw new Error("cannot build a parcel from zero items")
  }

  const measured = await variantShippingForSeller(
    knex, input.seller_id, input.items.map((i) => i.variant_id)
  )

  const blocked: Array<{ variant_id: string; missing: string[]; reason: string }> = []
  const parcels: Parcel[] = []
  for (const item of input.items) {
    const row = measured.get(item.variant_id)
    // An absent row is INCOMPLETE, not "look elsewhere". Today the table holds
    // 0 rows, so this is the branch every live variant takes.
    const candidate: Partial<VariantShipping> & { variant_id: string } = row
      ? { ...row, seller_id: input.seller_id }
      : { variant_id: item.variant_id, seller_id: input.seller_id, source: "UNSET" }

    // A quantity that is not a whole positive count is refused, not coerced:
    // `Math.trunc(NaN)` ran the loop zero times, which dropped the item out of
    // the parcel with no `blocked` entry — an under-priced box, silently.
    const quantity = item.quantity === undefined ? 1 : unitCount(item.quantity)
    if (quantity === null) {
      throw new ShipmentItemsUnresolved([
        `a usable quantity for ${item.variant_id} (got ${String(item.quantity)})`,
      ])
    }

    try {
      const unit = toParcel(candidate, input.divisor)
      for (let n = 0; n < quantity; n++) {
        parcels.push(n === 0 ? unit : toParcel(candidate, input.divisor))
      }
    } catch (e) {
      const gate = canPublishForCarrier(candidate)
      blocked.push({
        variant_id: item.variant_id,
        missing: gate.missing,
        reason: gate.reason ?? (e instanceof Error ? e.message : String(e)),
      })
    }
  }

  // Refuse the whole shipment, not the measured part of it. A parcel built
  // from three of five items is a price for a box that will not contain the
  // other two.
  if (blocked.length > 0) throw new VariantNotMeasured(input.seller_id, blocked)
  return parcels.length === 1 ? parcels[0] : combineParcels(parcels, input.divisor)
}

/**
 * The selection-time decision: may this seller sell these items through this
 * shipping option?
 *
 * A manual option returns `carrier_rated: false` without a single measurement
 * being read, so the flat-rate path is untouched. A carrier option returns the
 * attested parcel it may be rated on, or raises naming every variant that is
 * holding it back.
 */
export const assertOptionSellable = async (
  knex: SqlRunner,
  input: {
    option: ShippingOptionRef
    seller_id: string
    items: ShipmentItem[]
    divisor?: number
  }
): Promise<{ carrier_rated: boolean; parcel: Parcel | null }> => {
  if (!isCarrierRatedOption(input.option)) {
    return { carrier_rated: false, parcel: null }
  }
  return {
    carrier_rated: true,
    parcel: await parcelForSellerShipment(knex, {
      seller_id: input.seller_id, items: input.items, divisor: input.divisor,
    }),
  }
}

/**
 * Rate one seller's shipment end to end, from item ids rather than from a
 * parcel a caller assembled.
 *
 * 🔑 This is the entry point a checkout should use. `quoteShipment` takes a
 * parcel it has to trust; this one builds the parcel itself, from the seller's
 * own rows, so there is no window in which an unmeasured variant is priced.
 *
 * It also validates the origin, which `quoteShipment` never did — rating
 * against a half-address produces a price for a pickup no courier can make.
 * Serviceability stays a booking-time question (F-31): an unverified origin may
 * still be quoted, it may not be collected from.
 */
export const quoteForSellerShipment = async (
  knex: SqlRunner,
  input: {
    seller_id: string
    carrier_id: string
    option: ShippingOptionRef
    origin: PickupOrigin
    destination: Destination
    items: ShipmentItem[]
    currency_code: string
    divisor?: number
    cod_amount_minor?: number | null
    fallback?: FallbackRate | null
  }
): Promise<{ carrier_rated: boolean; quotes: Quote[] | null; parcel: Parcel | null }> => {
  const sellable = await assertOptionSellable(knex, {
    option: input.option, seller_id: input.seller_id,
    items: input.items, divisor: input.divisor,
  })
  if (!sellable.carrier_rated || !sellable.parcel) {
    return { carrier_rated: false, quotes: null, parcel: null }
  }

  const origin = validateOrigin(input.origin)
  if (!origin.ok) {
    throw new NoQuoteAvailable(
      `seller ${input.seller_id} pickup origin is incomplete — missing: ` +
        `${origin.missing.join(", ")}${origin.reason ? ` (${origin.reason})` : ""}`
    )
  }

  return {
    carrier_rated: true,
    parcel: sellable.parcel,
    quotes: await quoteShipment(
      input.carrier_id,
      {
        origin: input.origin,
        destination: input.destination,
        parcel: sellable.parcel,
        currency_code: input.currency_code,
        cod_amount_minor: input.cod_amount_minor ?? null,
      },
      { fallback: input.fallback }
    ),
  }
}

/**
 * Rate a multi-seller cart: one quote set per seller shipment.
 *
 * One seller failing must not fail the cart. Each seller's outcome is returned
 * separately so checkout can show the others and say plainly which seller
 * cannot ship — the per-seller order split makes that the natural shape.
 */
export const quoteMultiSeller = async (
  requests: Array<{ seller_id: string; carrier_id: string; req: RateRequest; fallback?: FallbackRate | null }>
): Promise<Array<{ seller_id: string; quotes: Quote[] | null; error?: string; unserviceable?: boolean }>> => {
  const out = []
  for (const r of requests) {
    try {
      out.push({ seller_id: r.seller_id, quotes: await quoteShipment(r.carrier_id, r.req, { fallback: r.fallback }) })
    } catch (e) {
      out.push({
        seller_id: r.seller_id,
        quotes: null,
        error: e instanceof Error ? e.message : String(e),
        unserviceable: e instanceof NoQuoteAvailable ? e.unserviceable : false,
      })
    }
  }
  return out
}
