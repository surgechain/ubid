/**
 * F-34 · Carrier registration through Medusa's fulfillment architecture.
 *
 * Two things are proven here, and the second matters more than the first:
 *   1. an unconfigured provider refuses every operation;
 *   2. there is NO path by which production reaches the mock carrier.
 */

import {
  FulfillmentContextMissing, UbidCarrierFulfillmentService,
} from "../services/ubid-carrier-fulfillment"
import {
  assertMockNotInProduction, bootstrapCarriers, mockCarrierAllowed, MockCarrierRefused,
} from "../bootstrap"
import { clearCarriers, listCarriers, CarrierNotConnected } from "../../../lib/ubid-shipping/carrier/base"
import { ShipmentItemsUnresolved } from "../../../lib/ubid-shipping/quote"

/**
 * The cart lines a rate is built FROM. Identifiers only — the parcel itself is
 * read from the seller's measurement rows inside `calculatePrice`, which is why
 * the priced-successfully control lives in the database-backed suite
 * (`lib/ubid-shipping/__tests__/carrier-parcel-rebuild-db.unit.spec.ts`) and
 * not here: there is no longer any way to hand this method a parcel.
 */
const CART_ITEMS = [
  { variant_id: "var_rate", quantity: 1, offer: { seller_id: "sel_a" } },
]

/**
 * A parcel as a caller could actually present one: JSON, from a JSONB column or
 * a request body. The F-30 attestation is a module-private Symbol, so no JSON
 * ever carries it — which is exactly why this object is ignored rather than
 * trusted.
 */
const JSON_PARCEL = JSON.parse(JSON.stringify({
  weight_grams: 100, length_mm: 100, width_mm: 100, height_mm: 100,
  chargeable_weight_grams: 100,
}))
const ORIGIN = {
  seller_id: "sel_a", contact_name: "Juan", contact_phone: "09171234567",
  country_code: "ph", region: "NCR", province: "Metro Manila",
  city_municipality: "Quezon City", barangay: "Brgy Holy Spirit",
  street_address: "12 Mahogany St", postal_code: "1127",
}
const DEST = {
  country_code: "ph", region: "Region VII", province: "Cebu",
  city_municipality: "Cebu City", barangay: "Brgy Lahug",
  street_address: "9 Salinas Dr", postal_code: "6000",
  contact_name: "Maria", contact_phone: "09181234567",
}

afterEach(() => clearCarriers())

describe("the provider fails closed when no carrier is configured", () => {
  const svc = new UbidCarrierFulfillmentService(null, {})

  it("still advertises options, so an operator can SEE it is unconfigured", async () => {
    const opts = await svc.getFulfillmentOptions()
    expect(opts.length).toBeGreaterThan(0)
  })

  it("but refuses to validate a shipping option", async () => {
    await expect(svc.validateOption({ service_code: "STD" })).rejects.toThrow(CarrierNotConnected)
  })

  it("names the PROVIDER in its refusal, not just some missing carrier", async () => {
    // An operator reading a log needs to know which registered provider is
    // inert. Without this assertion the explicit `unconfigured` branch is
    // behaviourally invisible — the registry lookup would throw anyway — and
    // a mutation removing it survives.
    await expect(svc.validateOption({ service_code: "STD" }))
      .rejects.toThrow(/ubid-carrier.*no carrier configured for this provider instance/)
  })

  it("refuses to validate fulfillment data", async () => {
    await expect(svc.validateFulfillmentData({}, {}, {})).rejects.toThrow(CarrierNotConnected)
  })

  it("reports it cannot calculate rather than throwing at rate time", async () => {
    expect(await svc.canCalculate()).toBe(false)
  })

  it("refuses to price", async () => {
    await expect(svc.calculatePrice({}, {}, {
      ubid_origin: ORIGIN, ubid_destination: DEST, items: CART_ITEMS, currency_code: "php",
    })).rejects.toThrow(CarrierNotConnected)
  })

  it("refuses to create a fulfillment", async () => {
    await expect(svc.createFulfillment({}, [], undefined, {})).rejects.toThrow(CarrierNotConnected)
  })

  it("refuses to cancel", async () => {
    await expect(svc.cancelFulfillment({ awb: "AWB1" })).rejects.toThrow(CarrierNotConnected)
  })

  it("refuses to produce a label", async () => {
    await expect(svc.getShipmentDocuments({ awb: "AWB1" })).rejects.toThrow(CarrierNotConnected)
  })
})

describe("a configured provider whose carrier is not registered still refuses", () => {
  const svc = new UbidCarrierFulfillmentService(null, { carrier: "jt_ph" })

  it("names a carrier but cannot reach one", async () => {
    // This is the production shape today: the provider is registered in
    // medusa-config, and the adapter does not exist.
    await expect(svc.validateOption({ service_code: "STD" })).rejects.toThrow(CarrierNotConnected)
    expect(await svc.canCalculate()).toBe(false)
  })
})

describe("a rate needs a measured parcel — and the caller cannot supply one", () => {
  it("refuses to price without origin, destination and parcel", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(null, { carrier: "mock_ph" })
    await expect(svc.calculatePrice({ service_code: "STD" }, {}, { currency_code: "php" }))
      .rejects.toThrow(/measured parcel/)
  })

  it("⛔ a parcel on the context is NOT a parcel — rating still needs the cart's items", async () => {
    // Production delivers this context as JSON, so a parcel here can never
    // carry the F-30 attestation. It is ignored rather than trusted: with the
    // items absent there is nothing to read measurements for, and the supplied
    // weight does not stand in for them.
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(null, { carrier: "mock_ph" })
    await expect(svc.calculatePrice({ service_code: "STD" }, {}, {
      ubid_origin: ORIGIN, ubid_destination: DEST, ubid_parcel: JSON_PARCEL,
      currency_code: "php",
    })).rejects.toThrow(ShipmentItemsUnresolved)
  })

  it("refuses to price without a database to read the measurements from", async () => {
    // The measurements are the price. No connection, no rate — a guessed box
    // here would be the zero-peso defect with a different cause.
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(null, { carrier: "mock_ph" })
    await expect(svc.calculatePrice({ service_code: "STD" }, {}, {
      ubid_origin: ORIGIN, ubid_destination: DEST, items: CART_ITEMS, currency_code: "php",
    })).rejects.toThrow(FulfillmentContextMissing)
  })

  it("refuses a cart line nobody can attribute to a seller", async () => {
    // Which seller's measurements would be read? Dropping the line instead
    // would price a box with one of its contents missing.
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(null, { carrier: "mock_ph" })
    await expect(svc.calculatePrice({ service_code: "STD" }, {}, {
      ubid_origin: ORIGIN, ubid_destination: DEST,
      items: [{ variant_id: "var_rate", quantity: 1 }], currency_code: "php",
    })).rejects.toThrow(/the seller that offers var_rate/)
  })

  it("refuses one shipment holding two sellers' lines", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(null, { carrier: "mock_ph" })
    await expect(svc.calculatePrice({ service_code: "STD" }, {}, {
      ubid_origin: ORIGIN, ubid_destination: DEST, currency_code: "php",
      items: [
        { variant_id: "var_rate", quantity: 1, offer: { seller_id: "sel_a" } },
        { variant_id: "var_other", quantity: 1, offer: { seller_id: "sel_b" } },
      ],
    })).rejects.toThrow(/one seller for this shipment/)
  })
})

describe("⛔ the mock carrier can never be reached in production", () => {
  it("is not registered without an explicit opt-in", () => {
    const r = bootstrapCarriers({ NODE_ENV: "development" })
    expect(r.registered).not.toContain("mock_ph")
    expect(listCarriers()).toEqual([])
    expect(r.skipped.find((s) => s.carrier === "mock_ph")?.reason)
      .toContain("UBID_ENABLE_MOCK_CARRIER")
  })

  it("is NOT registered in production even WITH the explicit opt-in", () => {
    // The load-bearing case: two independent conditions, because either alone
    // is one typo away from shipping parcels through a simulator.
    const r = bootstrapCarriers({ NODE_ENV: "production", UBID_ENABLE_MOCK_CARRIER: "true" })
    expect(r.registered).toEqual([])
    expect(listCarriers()).toEqual([])
    expect(r.skipped.find((s) => s.carrier === "mock_ph")?.reason).toContain("production")
  })

  it("the decision is refused for production regardless of casing", () => {
    for (const env of ["production", "PRODUCTION", "Production"]) {
      expect(mockCarrierAllowed({ NODE_ENV: env, UBID_ENABLE_MOCK_CARRIER: "true" }).allowed).toBe(false)
    }
  })

  it("only the exact string 'true' opts in — not 1, yes or TRUE", () => {
    for (const v of ["1", "yes", "TRUE", "on", ""]) {
      expect(mockCarrierAllowed({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: v }).allowed).toBe(false)
    }
    expect(mockCarrierAllowed({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" }).allowed).toBe(true)
  })

  it("startup REFUSES outright if production is configured with the mock enabled", () => {
    expect(() => assertMockNotInProduction({
      NODE_ENV: "production", UBID_ENABLE_MOCK_CARRIER: "true",
    })).toThrow(MockCarrierRefused)
    // ...and says why, in terms an operator can act on.
    try {
      assertMockNotInProduction({ NODE_ENV: "production", UBID_ENABLE_MOCK_CARRIER: "true" })
    } catch (e) {
      expect((e as Error).message).toContain("no courier will collect")
    }
  })

  it("does not refuse a correctly configured production deployment", () => {
    expect(() => assertMockNotInProduction({ NODE_ENV: "production" })).not.toThrow()
  })

  it("registers the mock only in a non-production environment with the opt-in", () => {
    const r = bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    expect(r.registered).toEqual(["mock_ph"])
  })
})

describe("real carriers register only with credentials", () => {
  it("jt_ph is skipped with no credentials, and says so", () => {
    const r = bootstrapCarriers({ NODE_ENV: "production" })
    expect(r.registered).toEqual([])
    expect(r.skipped.find((s) => s.carrier === "jt_ph")?.reason).toContain("no credentials")
  })

  it("jt_ph is STILL skipped with credentials — the adapter is UNVERIFIED, not written", () => {
    // Honest failure: a credential does not conjure a verified API contract.
    const r = bootstrapCarriers({ NODE_ENV: "production", JT_PH_API_KEY: "sk_test_xxx" })
    expect(r.registered).toEqual([])
    expect(r.skipped.find((s) => s.carrier === "jt_ph")?.reason).toContain("UNVERIFIED")
  })
})
