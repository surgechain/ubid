/**
 * Philippine shipping — carrier-independent proofs (ADR-010).
 *
 * Nothing here touches a network. The mock carrier exists so the whole
 * lifecycle and failure matrix can be proven before any real carrier answers.
 */

import {
  chargeableGrams, volumetricGrams, gramsFromKg, mmFromCm, requirePositiveInt,
  InvalidMeasurement, DEFAULT_VOLUMETRIC_DIVISOR,
} from "../units"
import {
  canPublishForCarrier, combineParcels, deriveShippableState, fromShopifyVariant,
  missingMeasurements, NotShippable, shippabilityReport, toParcel,
} from "../shippability"
import {
  assertDestinationUsable, assertOriginUsable, InvalidDestination, InvalidOrigin,
  isValidPhPhone, isValidPhPostalCode, missingOriginFields, normalizeOrigin,
  OriginNotServiceable, validateDestination, validateOrigin,
} from "../origin"
import {
  decideTransition, isTerminal, mapStatus, UnknownCarrierStatus,
} from "../carrier/normalize"
import {
  clearCarriers, getCarrier, registerCarrier, CarrierNotConnected,
} from "../carrier/base"
import { MockPhCarrier, MOCK_STATUS_MAP } from "../carrier/mock-ph"
import {
  asFallbackQuote, NoQuoteAvailable, quoteMultiSeller, quoteShipment,
  sellerShipmentFromLines, ShipmentItemsUnresolved, shipmentItemsForFulfillment,
} from "../quote"

const ORIGIN = {
  seller_id: "sel_a",
  contact_name: "Juan dela Cruz",
  contact_phone: "09171234567",
  country_code: "ph",
  region: "NCR",
  province: "Metro Manila",
  city_municipality: "Quezon City",
  barangay: "Barangay Holy Spirit",
  street_address: "12 Mahogany St",
  postal_code: "1127",
}

const DEST = {
  country_code: "ph",
  region: "Region VII",
  province: "Cebu",
  city_municipality: "Cebu City",
  barangay: "Barangay Lahug",
  street_address: "9 Salinas Drive",
  postal_code: "6000",
  contact_name: "Maria Santos",
  contact_phone: "+639181234567",
}

const SHOE = {
  variant_id: "var_shoe",
  weight_grams: 900, length_mm: 330, width_mm: 220, height_mm: 130,
  package_type: "BOX" as const, shippable_state: "SHIPPABLE" as const,
  source: "SELLER" as const,
}

describe("units — integers only, and zero is wrong rather than missing", () => {
  it("refuses zero, negative, fractional and non-finite measurements", () => {
    for (const bad of [0, -1, 1.5, NaN, Infinity, "900" as unknown, null, undefined]) {
      expect(() => requirePositiveInt("weight_grams", bad)).toThrow(InvalidMeasurement)
    }
    expect(requirePositiveInt("weight_grams", 900)).toBe(900)
  })

  it("volumetric grams reduce to L*W*H/divisor because the unit factors cancel", () => {
    // 33 x 22 x 13 cm = 9438 cm3; /3500 = 2.697 kg -> 2697 g, rounded up.
    expect(volumetricGrams(330, 220, 130)).toBe(Math.ceil((330 * 220 * 130) / 3500))
    expect(volumetricGrams(330, 220, 130)).toBe(2697)
  })

  it("rounds volumetric UP — a quote that rounds down fails at pickup", () => {
    expect(volumetricGrams(100, 100, 100)).toBe(Math.ceil(1000000 / 3500))
    expect(volumetricGrams(100, 100, 100)).toBe(286)
  })

  it("charges the GREATER of actual and volumetric", () => {
    // A light bulky shoe box bills on volume, not on its 900 g.
    expect(chargeableGrams(900, 330, 220, 130)).toBe(2697)
    // A dense small parcel bills on its actual weight.
    expect(chargeableGrams(5000, 100, 100, 100)).toBe(5000)
  })

  it("honours a carrier's own divisor rather than assuming 3500", () => {
    expect(DEFAULT_VOLUMETRIC_DIVISOR).toBe(3500)
    expect(volumetricGrams(330, 220, 130, 5000)).toBeLessThan(volumetricGrams(330, 220, 130, 3500))
  })

  it("converts kg and cm, refusing a zero result", () => {
    expect(gramsFromKg(0.9)).toBe(900)
    expect(gramsFromKg("1.25")).toBe(1250)
    expect(mmFromCm(33)).toBe(330)
    expect(() => gramsFromKg(0)).toThrow(InvalidMeasurement)
    expect(() => mmFromCm(0.04)).toThrow(InvalidMeasurement)
  })
})

describe("F-30 — shippability, without inventing a single number", () => {
  it("reports every missing measurement, and counts zero as missing", () => {
    expect(missingMeasurements({})).toEqual(["weight_grams", "length_mm", "width_mm", "height_mm"])
    expect(missingMeasurements({ ...SHOE, weight_grams: 0 })).toEqual(["weight_grams"])
    expect(missingMeasurements(SHOE)).toEqual([])
  })

  it("a variant with no measurements is INCOMPLETE, never SHIPPABLE", () => {
    expect(deriveShippableState({ variant_id: "v", source: "SELLER" })).toBe("INCOMPLETE")
  })

  it("measurements without a stated source stay INCOMPLETE", () => {
    // Numbers nobody will vouch for are the defect this card exists to prevent.
    expect(deriveShippableState({ ...SHOE, source: "UNSET" })).toBe("INCOMPLETE")
  })

  it("preserves a deliberate DIGITAL or NOT_SHIPPABLE declaration", () => {
    expect(deriveShippableState({ variant_id: "v", shippable_state: "DIGITAL" })).toBe("DIGITAL")
    expect(deriveShippableState({ variant_id: "v", shippable_state: "NOT_SHIPPABLE" })).toBe("NOT_SHIPPABLE")
  })

  it("the publish gate names the missing field instead of just refusing", () => {
    const gate = canPublishForCarrier({ variant_id: "var_x", weight_grams: 900, source: "SELLER" })
    expect(gate.ok).toBe(false)
    expect(gate.missing).toEqual(["length_mm", "width_mm", "height_mm"])
    expect(gate.reason).toContain("length_mm")
  })

  it("refuses to build a parcel from an unmeasured variant", () => {
    expect(() => toParcel({ variant_id: "var_x", source: "SELLER" })).toThrow(NotShippable)
    // ...and does not substitute a default weight on the way out.
    try {
      toParcel({ variant_id: "var_x", source: "SELLER" })
    } catch (e) {
      expect((e as NotShippable).missing).toContain("weight_grams")
    }
  })

  it("builds a parcel with the chargeable weight already resolved", () => {
    expect(toParcel(SHOE).chargeable_weight_grams).toBe(2697)
  })

  it("combines items: weight adds, footprint is the largest, heights stack", () => {
    const two = combineParcels([toParcel(SHOE), toParcel(SHOE)])
    expect(two.weight_grams).toBe(1800)
    expect(two.length_mm).toBe(330)
    expect(two.height_mm).toBe(260)
    // Over-estimating costs pesos; under-estimating costs a failed pickup.
    expect(two.chargeable_weight_grams).toBeGreaterThan(toParcel(SHOE).chargeable_weight_grams)
  })

  it("Shopify import: a weight WITHOUT dimensions stays INCOMPLETE", () => {
    const v = fromShopifyVariant("sel_a", "var_1", { grams: 850 }, "shopify:123")
    expect(v.weight_grams).toBe(850)
    expect(v.source).toBe("IMPORT_SHOPIFY")
    // The load-bearing assertion: a weight alone cannot produce a volumetric
    // figure, and for a light bulky parcel volumetric is what bills.
    expect(v.shippable_state).toBe("INCOMPLETE")
  })

  it("Shopify import: maps pounds and grams, and DROPS an unknown unit", () => {
    expect(fromShopifyVariant("sel_a", "v", { weight: 2, weight_unit: "lb" }).weight_grams).toBe(907)
    expect(fromShopifyVariant("sel_a", "v", { weight: 500, weight_unit: "g" }).weight_grams).toBe(500)
    // A pound read as a kilogram is a 2.2x error that looks plausible.
    expect(fromShopifyVariant("sel_a", "v", { weight: 2, weight_unit: "stone" }).weight_grams).toBeNull()
  })

  it("Shopify import: requires_shipping false becomes DIGITAL, not INCOMPLETE", () => {
    expect(fromShopifyVariant("sel_a", "v", { requires_shipping: false }).shippable_state).toBe("DIGITAL")
  })

  it("reports the catalogue's real shape — which today is 100% incomplete", () => {
    const catalogue = Array.from({ length: 307 }, (_, i) => ({ variant_id: `v${i}`, source: "UNSET" as const }))
    const r = shippabilityReport(catalogue)
    expect(r.total).toBe(307)
    expect(r.shippable).toBe(0)
    expect(r.incomplete).toBe(307)
    expect(r.missing_counts.weight_grams).toBe(307)
  })
})

describe("F-31 — Philippine origin, four levels not three", () => {
  it("requires the barangay for PH and does not for elsewhere", () => {
    const noBarangay = { ...ORIGIN, barangay: "" }
    expect(missingOriginFields(noBarangay)).toEqual(["barangay"])
    expect(missingOriginFields({ ...noBarangay, country_code: "sg" })).toEqual([])
  })

  it("treats whitespace as absent, which NOT NULL alone would accept", () => {
    expect(missingOriginFields({ ...ORIGIN, barangay: "   " })).toEqual(["barangay"])
  })

  it("validates PH postal codes as exactly four digits", () => {
    expect(isValidPhPostalCode("1127")).toBe(true)
    for (const bad of ["112", "11270", "abcd", "", null]) {
      expect(isValidPhPostalCode(bad)).toBe(false)
    }
  })

  it("validates reachable PH phone numbers in their common forms", () => {
    for (const ok of ["09171234567", "+639171234567", "639171234567", "0917 123 4567", "(02) 8123456"]) {
      expect(isValidPhPhone(ok)).toBe(true)
    }
    for (const bad of ["12345", "+1 555 0100", "", null]) {
      expect(isValidPhPhone(bad)).toBe(false)
    }
  })

  it("a complete PH origin validates", () => {
    expect(validateOrigin(ORIGIN)).toEqual({ ok: true, missing: [] })
  })

  it("FAILS CLOSED: no origin at all", () => {
    expect(() => assertOriginUsable("sel_a", null, "SERVICEABLE")).toThrow(InvalidOrigin)
  })

  it("FAILS CLOSED: an incomplete origin, even if marked serviceable", () => {
    expect(() => assertOriginUsable("sel_a", { ...ORIGIN, barangay: "" }, "SERVICEABLE")).toThrow(InvalidOrigin)
  })

  it("FAILS CLOSED: UNKNOWN serviceability is refused as firmly as NOT_SERVICEABLE", () => {
    // "We have not checked" is not "it is fine".
    expect(() => assertOriginUsable("sel_a", ORIGIN, "UNKNOWN")).toThrow(OriginNotServiceable)
    expect(() => assertOriginUsable("sel_a", ORIGIN, null)).toThrow(OriginNotServiceable)
    expect(() => assertOriginUsable("sel_a", ORIGIN, "NOT_SERVICEABLE")).toThrow(OriginNotServiceable)
    expect(() => assertOriginUsable("sel_a", ORIGIN, "RESTRICTED")).toThrow(OriginNotServiceable)
  })

  it("passes only a complete, carrier-confirmed origin", () => {
    expect(() => assertOriginUsable("sel_a", ORIGIN, "SERVICEABLE")).not.toThrow()
  })

  it("normalises for submission without losing the barangay", () => {
    const n = normalizeOrigin({ ...ORIGIN, barangay: "  Barangay   Holy Spirit ", contact_phone: "0917 123-4567" })
    expect(n.barangay).toBe("Barangay Holy Spirit")
    expect(n.contact_phone).toBe("09171234567")
  })
})

describe("F-31 — the destination is gated too, not only the origin", () => {
  it("a complete PH destination validates", () => {
    expect(validateDestination(DEST)).toEqual({ ok: true, missing: [] })
    expect(() => assertDestinationUsable(DEST)).not.toThrow()
  })

  it("FAILS CLOSED: no destination at all", () => {
    expect(() => assertDestinationUsable(null)).toThrow(InvalidDestination)
    expect(() => assertDestinationUsable(undefined)).toThrow(/has no destination/)
  })

  it("FAILS CLOSED: a destination with no barangay", () => {
    const { barangay: _b, ...half } = DEST
    expect(validateDestination(half).missing).toEqual(["barangay"])
    expect(() => assertDestinationUsable(half)).toThrow(InvalidDestination)
  })

  it("🔑 FAILS CLOSED: a destination with no region, which the TYPE now also forbids", () => {
    // `Destination.region` used to be declared optional while this check
    // required it — a caller trusting the type compiled and was refused at the
    // booking gate. The type was corrected to match the gate; the runtime check
    // stays, because an address arriving as JSON obeys no declaration.
    const { region: _r, ...noRegion } = DEST
    expect(validateDestination(noRegion).missing).toEqual(["region"])
    expect(() => assertDestinationUsable(noRegion)).toThrow(/missing: region/)
    expect(() => assertDestinationUsable({ ...DEST, region: "   " })).toThrow(/missing: region/)
  })

  it("names the DESTINATION, so a refusal does not send an operator to the pickup address", () => {
    expect(() => assertDestinationUsable({ ...DEST, barangay: "" }))
      .toThrow(/destination is not usable/)
  })

  it("applies the same postal-code and phone rules as the origin", () => {
    expect(() => assertDestinationUsable({ ...DEST, postal_code: "600" }))
      .toThrow(/four digits/)
    expect(() => assertDestinationUsable({ ...DEST, contact_phone: "+1 555 0100" }))
      .toThrow(/reachable PH number/)
  })

  it("does not require a barangay outside the Philippines", () => {
    const { barangay: _b, ...sg } = DEST
    expect(() => assertDestinationUsable({
      ...sg, country_code: "sg", postal_code: "1127", contact_phone: "09181234567",
    })).not.toThrow()
  })
})

describe("carrier status normalisation — never guess a state", () => {
  it("maps known statuses case- and space-insensitively", () => {
    expect(mapStatus("mock_ph", MOCK_STATUS_MAP, " delivered ")).toBe("DELIVERED")
  })

  it("RAISES on an unknown status instead of assuming IN_TRANSIT or DELIVERED", () => {
    expect(() => mapStatus("mock_ph", MOCK_STATUS_MAP, "ARRIVED_AT_SORTING_HUB_7")).toThrow(UnknownCarrierStatus)
    try {
      mapStatus("mock_ph", MOCK_STATUS_MAP, "WEATHER_HOLD")
    } catch (e) {
      expect((e as UnknownCarrierStatus).raw_status).toBe("WEATHER_HOLD")
      expect((e as Error).message).toContain("Refusing to guess")
    }
  })

  it("knows which states are terminal", () => {
    for (const s of ["DELIVERED", "RETURNED", "CANCELLED", "LOST"] as const) {
      expect(isTerminal(s)).toBe(true)
    }
    for (const s of ["IN_TRANSIT", "BOOKED", "FAILED_DELIVERY"] as const) {
      expect(isTerminal(s)).toBe(false)
    }
  })

  it("applies forward progress", () => {
    expect(decideTransition("BOOKED", "IN_TRANSIT")).toEqual({ apply: true, next: "IN_TRANSIT", reason: "applied" })
  })

  it("IGNORES a stale event that would walk the shipment backwards", () => {
    const d = decideTransition("OUT_FOR_DELIVERY", "IN_TRANSIT")
    expect(d.apply).toBe(false)
    expect(d.reason).toBe("stale")
    expect(d.next).toBe("OUT_FOR_DELIVERY")
  })

  it("NEVER leaves a terminal state, however late the webhook arrives", () => {
    // A delivered parcel does not become in-transit because a retry landed.
    for (const incoming of ["IN_TRANSIT", "OUT_FOR_DELIVERY", "FAILED_DELIVERY", "LOST"] as const) {
      const d = decideTransition("DELIVERED", incoming)
      expect(d.apply).toBe(false)
      expect(d.next).toBe("DELIVERED")
      expect(d.reason).toBe("terminal")
    }
  })

  it("recognises a duplicate as a duplicate, not as progress", () => {
    expect(decideTransition("IN_TRANSIT", "IN_TRANSIT").reason).toBe("duplicate")
  })

  it("allows a genuine retry at the same stage, ordered by when it happened", () => {
    const earlier = new Date("2026-09-04T01:00:00Z")
    const later = new Date("2026-09-04T05:00:00Z")
    expect(decideTransition("FAILED_DELIVERY", "OUT_FOR_DELIVERY",
      { current_at: earlier, incoming_at: later }).apply).toBe(true)
    expect(decideTransition("FAILED_DELIVERY", "OUT_FOR_DELIVERY",
      { current_at: later, incoming_at: earlier }).apply).toBe(false)
  })

  it("an UNKNOWN mapping never becomes a state change", () => {
    expect(decideTransition("IN_TRANSIT", "UNKNOWN").apply).toBe(false)
  })
})

describe("carrier registry — fails closed", () => {
  beforeEach(() => clearCarriers())
  afterEach(() => clearCarriers())

  it("an unregistered carrier raises rather than returning a stub", () => {
    expect(() => getCarrier("jt_ph")).toThrow(CarrierNotConnected)
  })

  it("a registered but unconfigured carrier still raises", () => {
    registerCarrier(new MockPhCarrier({ connected: false }))
    expect(() => getCarrier("mock_ph")).toThrow(CarrierNotConnected)
  })

  it("a connected carrier resolves", () => {
    registerCarrier(new MockPhCarrier())
    expect(getCarrier("mock_ph").id).toBe("mock_ph")
  })
})

describe("rating — never quote zero", () => {
  const parcel = toParcel(SHOE)
  const req = { origin: ORIGIN, destination: DEST, parcel, currency_code: "php" }

  beforeEach(() => clearCarriers())
  afterEach(() => clearCarriers())

  it("prices on chargeable weight, so a light bulky box is not underpriced", () => {
    registerCarrier(new MockPhCarrier())
    return quoteShipment("mock_ph", req).then((q) => {
      expect(q).toHaveLength(2)
      expect(q[0].amount_minor).toBeGreaterThan(0)
      expect(q[0].is_fallback).toBe(false)
      // 2698 g chargeable -> 3 kg band, not the 900 g actual weight's 1 kg.
      expect(q[0].amount_minor).toBe(8500 + 2 * 3000)
    })
  })

  it("REFUSES rather than returning ₱0 when rating fails and no fallback exists", async () => {
    registerCarrier(new MockPhCarrier({ fail_rating: true }))
    await expect(quoteShipment("mock_ph", req)).rejects.toThrow(NoQuoteAvailable)
  })

  it("a configured fallback is returned FLAGGED, never mistakable for a live rate", async () => {
    registerCarrier(new MockPhCarrier({ fail_rating: true }))
    const q = await quoteShipment("mock_ph", req, {
      fallback: { service_code: "FLAT", service_name: "Standard", amount_minor: 9900, currency_code: "php" },
    })
    expect(q[0].is_fallback).toBe(true)
    expect(q[0].service_name).toContain("estimated")
    expect(q[0].amount_minor).toBe(9900)
  })

  it("a zero or negative fallback is refused at construction", () => {
    for (const bad of [0, -1, 1.5]) {
      expect(() => asFallbackQuote("mock_ph",
        { service_code: "F", service_name: "F", amount_minor: bad, currency_code: "php" })).toThrow()
    }
  })

  it("an UNSERVICEABLE route is refused outright — a fallback would promise a delivery nobody agreed to", async () => {
    registerCarrier(new MockPhCarrier({ unserviceable_provinces: ["Cebu"] }))
    await expect(
      quoteShipment("mock_ph", req, {
        fallback: { service_code: "FLAT", service_name: "Std", amount_minor: 9900, currency_code: "php" },
      })
    ).rejects.toThrow(NoQuoteAvailable)
  })

  it("a carrier with no priced service has not quoted — that is not free shipping", async () => {
    const empty = new MockPhCarrier()
    ;(empty as any).rate = async () => []
    registerCarrier(empty)
    await expect(quoteShipment("mock_ph", req)).rejects.toThrow(NoQuoteAvailable)
  })
})

describe("multi-seller cart — one seller's failure is contained", () => {
  const parcel = toParcel(SHOE)
  beforeEach(() => clearCarriers())
  afterEach(() => clearCarriers())

  it("an unserviceable seller does not stop the others from checking out", async () => {
    registerCarrier(new MockPhCarrier({ unserviceable_provinces: ["Basilan"] }))
    const results = await quoteMultiSeller([
      { seller_id: "sel_a", carrier_id: "mock_ph",
        req: { origin: ORIGIN, destination: DEST, parcel, currency_code: "php" } },
      { seller_id: "sel_b", carrier_id: "mock_ph",
        req: { origin: { ...ORIGIN, seller_id: "sel_b", province: "Basilan" }, destination: DEST, parcel, currency_code: "php" } },
    ])
    expect(results[0].quotes).not.toBeNull()
    expect(results[0].quotes!.length).toBe(2)
    expect(results[1].quotes).toBeNull()
    expect(results[1].unserviceable).toBe(true)
    // The point: sel_a is quoted normally despite sel_b being unreachable.
    expect(results[0].error).toBeUndefined()
  })

  it("each seller is quoted independently on its own parcel", async () => {
    registerCarrier(new MockPhCarrier())
    const heavy = combineParcels([parcel, parcel, parcel])
    const results = await quoteMultiSeller([
      { seller_id: "sel_a", carrier_id: "mock_ph", req: { origin: ORIGIN, destination: DEST, parcel, currency_code: "php" } },
      { seller_id: "sel_b", carrier_id: "mock_ph", req: { origin: { ...ORIGIN, seller_id: "sel_b" }, destination: DEST, parcel: heavy, currency_code: "php" } },
    ])
    expect(results[1].quotes![0].amount_minor).toBeGreaterThan(results[0].quotes![0].amount_minor)
  })
})

/**
 * ⚠️ NEW — NOT RUN. Added alongside the parcel-rebuild change; the supervisor
 * runs the suites.
 *
 * F-30 · What a caller may still say about a parcel: which variants, and how
 * many. The weight is no longer among them — both carrier-facing methods read
 * it from the seller's own measurement rows — so these helpers are the whole
 * remaining caller-facing surface, and they are pure.
 */
describe("the shipment's contents are identified, never assumed", () => {
  const line = (over: Record<string, unknown> = {}) =>
    ({ variant_id: "var_shoe", quantity: 1, offer: { seller_id: "sel_a" }, ...over })

  it("derives the seller from the cart's own lines", () => {
    expect(sellerShipmentFromLines([line()])).toEqual({
      seller_id: "sel_a", items: [{ variant_id: "var_shoe", quantity: 1 }],
    })
  })

  it("reads the seller off a flat seller_id as well as off the offer", () => {
    expect(sellerShipmentFromLines([
      { variant_id: "var_shoe", quantity: 2, seller_id: "sel_b" },
    ]).seller_id).toBe("sel_b")
  })

  it("⛔ refuses a line nobody can attribute, rather than dropping it", () => {
    // A dropped line is a box missing an item, and a box missing an item
    // prices low — which is the failure this whole lane is written around.
    expect(() => sellerShipmentFromLines([line({ offer: null })]))
      .toThrow(ShipmentItemsUnresolved)
    expect(() => sellerShipmentFromLines([line({ offer: null })]))
      .toThrow(/the seller that offers var_shoe/)
  })

  it("⛔ refuses one shipment spanning two sellers", () => {
    expect(() => sellerShipmentFromLines([
      line(), line({ variant_id: "var_bag", offer: { seller_id: "sel_b" } }),
    ])).toThrow(/one seller for this shipment/)
  })

  it("a named seller NARROWS a multi-seller cart — it never claims a line", () => {
    const narrowed = sellerShipmentFromLines(
      [line(), line({ variant_id: "var_bag", offer: { seller_id: "sel_b" } })],
      { seller_id: "sel_b" }
    )
    expect(narrowed).toEqual({
      seller_id: "sel_b", items: [{ variant_id: "var_bag", quantity: 1 }],
    })
    // 🔑 And naming a seller with nothing in the cart selects nothing, rather
    // than reading somebody else's measurements for their box.
    expect(() => sellerShipmentFromLines([line()], { seller_id: "sel_c" }))
      .toThrow(/any item in this cart belonging to seller sel_c/)
  })

  it("an empty cart is a refusal, not an empty box", () => {
    expect(() => sellerShipmentFromLines([])).toThrow(ShipmentItemsUnresolved)
    expect(() => sellerShipmentFromLines(undefined)).toThrow(ShipmentItemsUnresolved)
  })

  it("reads Medusa's BigNumber-ish quantities", () => {
    expect(sellerShipmentFromLines([line({ quantity: "3" })]).items[0].quantity).toBe(3)
    expect(sellerShipmentFromLines([line({ quantity: { value: 2 } })]).items[0].quantity).toBe(2)
  })

  it("⛔ refuses a quantity that is not a whole positive count", () => {
    // NaN used to run the repeat loop zero times, silently omitting the item;
    // Infinity and 1e9 used to ask for an unbounded allocation.
    for (const quantity of [NaN, Infinity, 0, -1, 1.5, 1e9, null, "many"]) {
      expect(() => sellerShipmentFromLines([line({ quantity })]))
        .toThrow(ShipmentItemsUnresolved)
    }
  })

  it("joins a fulfillment's line items to the order's variants", () => {
    expect(shipmentItemsForFulfillment(
      [{ line_item_id: "li_1", quantity: 2 }],
      [{ id: "li_1", variant_id: "var_shoe" }]
    )).toEqual([{ variant_id: "var_shoe", quantity: 2 }])
  })

  it("ships only what THIS fulfillment names, not the whole order", () => {
    expect(shipmentItemsForFulfillment(
      [{ line_item_id: "li_1", quantity: 1 }],
      [{ id: "li_1", variant_id: "var_shoe" }, { id: "li_2", variant_id: "var_bag" }]
    )).toEqual([{ variant_id: "var_shoe", quantity: 1 }])
  })

  it("one line reserved across two inventory items is one set of goods", () => {
    // Medusa emits a row per reserved inventory item. Summing them would put a
    // second pair of shoes in a box that holds one.
    expect(shipmentItemsForFulfillment(
      [
        { line_item_id: "li_1", quantity: 1 },
        { line_item_id: "li_1", quantity: 1 },
      ],
      [{ id: "li_1", variant_id: "var_shoe" }]
    )).toEqual([{ variant_id: "var_shoe", quantity: 1 }])
  })

  it("⛔ refuses when the order does not carry the line the fulfillment names", () => {
    expect(() => shipmentItemsForFulfillment(
      [{ line_item_id: "li_missing", quantity: 1 }],
      [{ id: "li_1", variant_id: "var_shoe" }]
    )).toThrow(/the variant of line item li_missing/)
  })

  it("⛔ an empty fulfillment is a refusal — there is no parcel to build", () => {
    expect(() => shipmentItemsForFulfillment([], [{ id: "li_1", variant_id: "var_shoe" }]))
      .toThrow(/the items this fulfillment ships/)
  })
})
