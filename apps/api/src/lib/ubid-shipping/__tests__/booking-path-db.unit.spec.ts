/**
 * F-31 · The booking path, entered the way production enters it.
 *
 * The defect this file closes was not a wrong behaviour — it was an absent
 * caller. `bookShipment` held the idempotency key, the origin gate and
 * orphan-waybill recovery, and nothing in the application ever called it; the
 * suites that proved those properties imported the function directly, so they
 * would have stayed green if the function had been deleted from the request
 * path entirely.
 *
 * So every booking assertion below enters through
 * `UbidCarrierFulfillmentService.createFulfillment` — the method Medusa calls —
 * and this file never imports `bookShipment`. The second half proves the other
 * half of the defect: that an address can now legitimately become SERVICEABLE,
 * and what it costs to get there.
 */

import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { Client } from "pg"
import fs from "fs"
import path from "path"

import {
  destinationFromOrderAddress, FulfillmentContextMissing,
  UbidCarrierFulfillmentService,
} from "../../../modules/ubid-fulfillment/services/ubid-carrier-fulfillment"
import { bootstrapCarriers } from "../../../modules/ubid-fulfillment/bootstrap"
import {
  CarrierNotConnected, clearCarriers, registerCarrier,
} from "../carrier/base"
import { MockPhCarrier } from "../carrier/mock-ph"
import { InvalidOrigin, OriginNotServiceable } from "../origin"
import { ShipmentCancelled } from "../booking"
import {
  createPickupAddress, OriginRejected, pickupAddressById, updatePickupAddress,
  upsertVariantShipping,
} from "../repo"
import {
  simulatedVerificationAllowed, verifyPickupAddress, VerificationRefused,
} from "../verification"
import type { SqlRunner } from "../types"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_bookpath_test_${Date.now()}`
let client: Client

const conn = (database: string) =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })

const knex: SqlRunner = {
  raw: async <R,>(sql: string, binds: Record<string, unknown> = {}) => {
    const names: string[] = []
    const text = sql.replace(/(?<!:):(\w+)/g, (_m, name) => {
      names.push(name)
      return `$${names.length}`
    })
    const res = await client.query(text, names.map((n) => binds[n]))
    return { rows: res.rows as R[] }
  },
}

/**
 * The container the provider resolves its connection from. Only the one
 * registration the provider actually asks for is present, so a provider that
 * started reaching for anything else would fail here rather than silently work.
 */
const container = {
  resolve: (key: string) =>
    key === ContainerRegistrationKeys.PG_CONNECTION ? knex : undefined,
}

const ADDRESS = {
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
  country_code: "ph", region: "Region VII", province: "Cebu",
  city_municipality: "Cebu City", barangay: "Barangay Lahug",
  street_address: "9 Salinas Drive", postal_code: "6000",
  contact_name: "Maria Santos", contact_phone: "+639181234567",
}
const VARIANT = "var_shoe"
const LINE_ITEM = "li_shoe"

/** The one measured variant every booking below ships, 900 g in a 33×22×13 box. */
const measure = (seller_id: string, variant_id = VARIANT) =>
  upsertVariantShipping(knex, {
    seller_id, variant_id,
    weight_grams: 900, length_mm: 330, width_mm: 220, height_mm: 130,
    source: "SELLER", source_ref: seller_id,
  })

// The seller, the order, the destination and — since the parcel is rebuilt from
// the seller's own measurements — the PARCEL are NOT carried on `data`: that is
// the buyer's checkout selection, so trusting it would let a caller book on
// another seller's verified origin or against a weight nobody measured.
const fulfillmentData = (_seller_id: string, _order_id: string, over: Record<string, unknown> = {}) => ({
  ubid_quoted_amount_minor: 14500,
  service_code: "STD",
  currency_code: "php",
  ...over,
})

/**
 * The fulfillment items Medusa passes. They name a LINE ITEM, not a variant —
 * the variant is on the order — so the provider joins the two and then reads
 * that seller's measurements for it.
 */
const ITEMS = [{ line_item_id: LINE_ITEM, quantity: 1 }]

/**
 * The fulfillment Medusa created before calling the provider. Its id scopes the
 * idempotency key, because one seller's order can become several parcels.
 */
const FULFILLMENT = { id: "ful_medusa" }

/** The order the provider derives everything authoritative from. */
const orderFor = (seller_id: string, order_id: string) => ({
  id: order_id,
  seller_id,
  items: [{ id: LINE_ITEM, variant_id: VARIANT, quantity: 1 }],
  currency_code: "php",
  shipping_address: {
    first_name: "Maria",
    last_name: "Santos",
    phone: "+639181234567",
    address_1: DEST.street_address,
    city: DEST.city_municipality,
    province: DEST.province,
    postal_code: DEST.postal_code,
    country_code: "ph",
    metadata: { region: DEST.region, barangay: DEST.barangay },
  },
})

/**
 * A carrier that lets something else happen while it is being asked. Real
 * carriers take hundreds of milliseconds to answer, and a seller editing their
 * address inside that window is an ordinary Tuesday, not an exotic race.
 */
class RacingCarrier extends MockPhCarrier {
  constructor(private readonly whileAnswering: () => Promise<void>) {
    super()
  }
  async serviceability(origin: { province: string }, destination: { province: string }) {
    await this.whileAnswering()
    return super.serviceability(origin, destination)
  }
}

const shipmentsFor = async (seller_id: string) =>
  (await client.query(`SELECT * FROM ubid_shipment WHERE seller_id = $1`, [seller_id])).rows

/**
 * Give a seller an address, carry it through the real verification path, and
 * record the measurement the parcel is rebuilt from. Both are now preconditions
 * of a booking: the origin gate refuses an unverified address, and the F-30
 * gate refuses a variant this seller has not measured.
 */
const verifiedAddressFor = async (seller_id: string) => {
  await measure(seller_id)
  const addr = await createPickupAddress(knex, seller_id, ADDRESS)
  const outcome = await verifyPickupAddress(knex, {
    seller_id, address_id: addr.id, carrier_id: "mock_ph", destination: DEST,
    env: { NODE_ENV: "test", UBID_ALLOW_SIMULATED_VERIFICATION: "true" },
  })
  return { addr, outcome }
}

beforeAll(async () => {
  const a = conn("postgres")
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()
  client = conn(DB)
  await client.connect()
  await client.query(fs.readFileSync(path.join(MIGRATIONS, "2026-09-04-ubid-shipping.sql"), "utf8"))
  // The booking path now reads measurements, and they are seller-scoped.
  await client.query(fs.readFileSync(
    path.join(MIGRATIONS, "2026-12-25-ubid-variant-shipping-seller-scope.sql"), "utf8"))
}, 60000)

afterAll(async () => {
  if (client) await client.end()
  const a = conn("postgres")
  await a.connect()
  await a.query(`DROP DATABASE IF EXISTS "${DB}"`)
  await a.end()
}, 60000)

beforeEach(async () => {
  clearCarriers()
  await client.query(
    "TRUNCATE ubid_shipment, ubid_shipment_event, ubid_seller_pickup_address, ubid_variant_shipping"
  )
})
afterEach(() => clearCarriers())

describe("🔑 the provider is the caller — createFulfillment reaches the origin gate", () => {
  it("a seller with NO pickup address cannot book, and no shipment row is written", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
    // 🔑 Measured, so the ONLY thing wrong with this seller is the origin.
    // The parcel is rebuilt from these rows on the way to the gate, so a seller
    // with no measurements is refused for being unmeasured and this test would
    // pass on the wrong refusal — green even if the origin gate were deleted.
    await measure("sel_none")

    await expect(
      svc.createFulfillment(
      fulfillmentData("sel_none", "order_1"), ITEMS, orderFor("sel_none", "order_1"), FULFILLMENT
    )
    ).rejects.toThrow(InvalidOrigin)

    // The gate runs before anything is written. A DRAFT row here would be a
    // shipment the seller can see for a parcel no carrier was ever asked about.
    expect(await shipmentsFor("sel_none")).toHaveLength(0)
  })

  it("an UNVERIFIED origin refuses too — 'not checked' is not 'it is fine'", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
    await measure("sel_unverified") // measured; only the origin is in question
    const addr = await createPickupAddress(knex, "sel_unverified", ADDRESS)
    expect(addr.serviceability).toBe("UNKNOWN")

    await expect(
      svc.createFulfillment(
      fulfillmentData("sel_unverified", "order_2"), ITEMS, orderFor("sel_unverified", "order_2"), FULFILLMENT
    )
    ).rejects.toThrow(OriginNotServiceable)
    expect(await shipmentsFor("sel_unverified")).toHaveLength(0)
  })

  it("⛔ a request cannot supply its own serviceability to get past the gate", async () => {
    // The gate's input is read from the seller's stored row. If the provider
    // accepted it from `data`, this would book.
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
    // Measured, so the refusal below can only be the stored UNKNOWN winning
    // over the SERVICEABLE the caller put on `data`.
    await measure("sel_liar")
    await createPickupAddress(knex, "sel_liar", ADDRESS)

    await expect(svc.createFulfillment(
      fulfillmentData("sel_liar", "order_3", {
        origin_serviceability: "SERVICEABLE",
        ubid_origin_serviceability: "SERVICEABLE",
      }), ITEMS, orderFor("sel_liar", "order_3"), FULFILLMENT
    )).rejects.toThrow(OriginNotServiceable)
    expect(await shipmentsFor("sel_liar")).toHaveLength(0)
  })

  it("a VERIFIED origin books, and the waybill comes back through the provider", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
    await verifiedAddressFor("sel_ok")

    const res = await svc.createFulfillment(
      fulfillmentData("sel_ok", "order_4"), ITEMS, orderFor("sel_ok", "order_4"), FULFILLMENT
    ) as { data: Record<string, unknown>; labels: Array<{ tracking_number: string }> }

    expect(res.data.awb).toMatch(/^MOCKPH/)
    expect(res.labels[0].tracking_number).toBe(res.data.awb)

    const rows = await shipmentsFor("sel_ok")
    expect(rows).toHaveLength(1)
    expect(rows[0].state).toBe("BOOKED")
    expect(rows[0].awb).toBe(res.data.awb)
    // The row is attributed to the stored address, not to anything the caller sent.
    expect(rows[0].pickup_address_id).toMatch(/^ubspa_/)
    expect(rows[0].booking_key).toMatch(/^bk_/)
  })

  it("🔑 a retry through the provider returns the SAME waybill — one parcel, one AWB", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
    await verifiedAddressFor("sel_retry")

    const first = await svc.createFulfillment(
      fulfillmentData("sel_retry", "order_5"), ITEMS, orderFor("sel_retry", "order_5"), FULFILLMENT
    ) as { data: Record<string, unknown> }
    const second = await svc.createFulfillment(
      fulfillmentData("sel_retry", "order_5"), ITEMS, orderFor("sel_retry", "order_5"), FULFILLMENT
    ) as { data: Record<string, unknown> }

    expect(second.data.awb).toBe(first.data.awb)
    expect(second.data.ubid_shipment_id).toBe(first.data.ubid_shipment_id)
    // The seller is not billed twice, and support sees one shipment, not two.
    expect(await shipmentsFor("sel_retry")).toHaveLength(1)
  })

  it("a DIFFERENT order for the same seller gets its own waybill", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
    await verifiedAddressFor("sel_two")

    const a = await svc.createFulfillment(
      fulfillmentData("sel_two", "order_6a"), ITEMS, orderFor("sel_two", "order_6a"), FULFILLMENT
    ) as { data: Record<string, unknown> }
    const b = await svc.createFulfillment(
      fulfillmentData("sel_two", "order_6b"), ITEMS, orderFor("sel_two", "order_6b"), FULFILLMENT
    ) as { data: Record<string, unknown> }

    expect(b.data.awb).not.toBe(a.data.awb)
    expect(await shipmentsFor("sel_two")).toHaveLength(2)
  })

  it("orphan-waybill recovery survives the delegation — a timeout does not double-book", async () => {
    // The booking times out with a waybill already created carrier-side. The
    // provider must come back with THAT waybill, not a second one.
    registerCarrier(new MockPhCarrier({ booking_timeout: true, orphan_awb: "MOCKPHORPHAN1" }))
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
    await verifiedAddressFor("sel_orphan")

    const res = await svc.createFulfillment(
      fulfillmentData("sel_orphan", "order_7"), ITEMS, orderFor("sel_orphan", "order_7"), FULFILLMENT
    ) as { data: Record<string, unknown> }

    expect(res.data.awb).toBe("MOCKPHORPHAN1")
    expect(res.data.recovered_orphan_waybill).toBe(true)
    const rows = await shipmentsFor("sel_orphan")
    expect(rows).toHaveLength(1)
    expect(rows[0].state).toBe("BOOKED")
  })

  it("refuses rather than guesses when the booking context is incomplete", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
    await verifiedAddressFor("sel_ctx")

    // No fulfillment items and no order, so there is nothing to identify the
    // parcel's contents with — and the weight can no longer be handed over in
    // their place, which is what this refusal now means.
    await expect(svc.createFulfillment(fulfillmentData("sel_ctx", "order_8"), [], {}, {}))
      .rejects.toThrow(/measured parcel/)
    expect(await shipmentsFor("sel_ctx")).toHaveLength(0)
  })

  it("refuses when it cannot reach a database — a booking with no durable row is the orphan case", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(null, { carrier: "mock_ph" })
    await expect(svc.createFulfillment(
      fulfillmentData("sel_nodb", "order_9"), ITEMS, orderFor("sel_nodb", "order_9"), FULFILLMENT
    ))
      .rejects.toThrow(FulfillmentContextMissing)
  })
})

describe("the destination comes from the order when the caller does not supply one", () => {
  const ORDER_ADDRESS = {
    first_name: "Maria", last_name: "Santos", phone: "09181234567",
    address_1: "9 Salinas Drive", city: "Cebu City", province: "Cebu",
    postal_code: "6000", country_code: "PH",
    metadata: { barangay: "Barangay Lahug", region: "Region VII" },
  }

  it("books against the order's own shipping address", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
    await verifiedAddressFor("sel_addr")

    const { ubid_destination: _dest, ...noDest } = fulfillmentData("sel_addr", "order_14")
    const res = await svc.createFulfillment(
      noDest, ITEMS,
      {
        id: "order_14", seller_id: "sel_addr", currency_code: "php",
        items: [{ id: LINE_ITEM, variant_id: VARIANT, quantity: 1 }],
        shipping_address: ORDER_ADDRESS,
      },
      FULFILLMENT
    ) as { data: Record<string, unknown> }

    expect(res.data.awb).toMatch(/^MOCKPH/)
    expect(await shipmentsFor("sel_addr")).toHaveLength(1)
  })

  it("⚠️ refuses and NAMES the barangay when Medusa's address cannot carry one", async () => {
    // The PH hierarchy is four levels and Medusa's address is three. An order
    // address can be complete by Medusa's rules and still not be routable, and
    // `address_2` is not quietly promoted to barangay.
    const d = destinationFromOrderAddress({
      ...ORDER_ADDRESS, metadata: { region: "Region VII" },
    })
    expect(d.destination).toBeNull()
    expect(d.missing).toContain("destination.barangay")
  })

  it("refuses the booking rather than shipping to a half-address", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
    await verifiedAddressFor("sel_half")

    const { ubid_destination: _dest, ...noDest } = fulfillmentData("sel_half", "order_15")
    await expect(svc.createFulfillment(
      noDest, ITEMS, {
        id: "order_15",
        items: [{ id: LINE_ITEM, variant_id: VARIANT, quantity: 1 }],
        shipping_address: { ...ORDER_ADDRESS, metadata: { region: "Region VII" } },
      }, FULFILLMENT
    )).rejects.toThrow(/destination\.barangay/)
    expect(await shipmentsFor("sel_half")).toHaveLength(0)
  })

  it("a malformed PH destination postal code is refused, not rounded off", async () => {
    const d = destinationFromOrderAddress({ ...ORDER_ADDRESS, postal_code: "60" })
    expect(d.destination).toBeNull()
    expect(d.missing).toContain("destination.postal_code")
  })

  it("no address at all is a missing destination, not an empty one", () => {
    expect(destinationFromOrderAddress(null).destination).toBeNull()
    expect(destinationFromOrderAddress(undefined).missing).toEqual(["destination"])
  })
})

describe("⛔ registration is not enablement — the gates hold on the wired path", () => {
  it("an unconfigured provider refuses to create a fulfillment before touching a database", async () => {
    const svc = new UbidCarrierFulfillmentService(container, {})
    await expect(svc.createFulfillment(
      fulfillmentData("sel_x", "order_10"), ITEMS, orderFor("sel_x", "order_10"), FULFILLMENT
    ))
      .rejects.toThrow(CarrierNotConnected)
  })

  it("a named but uncredentialed carrier refuses, and writes nothing", async () => {
    // Production's shape today. The provider is registered; no adapter exists.
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "jt_ph" })
    await expect(svc.createFulfillment(
      fulfillmentData("sel_y", "order_11"), ITEMS, orderFor("sel_y", "order_11"), FULFILLMENT
    ))
      .rejects.toThrow(CarrierNotConnected)
    expect(await shipmentsFor("sel_y")).toHaveLength(0)
  })

  it("a production bootstrap leaves the provider with nothing to book through", async () => {
    bootstrapCarriers({ NODE_ENV: "production", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
    await expect(svc.createFulfillment(
      fulfillmentData("sel_z", "order_12"), ITEMS, orderFor("sel_z", "order_12"), FULFILLMENT
    ))
      .rejects.toThrow(CarrierNotConnected)
    expect(await shipmentsFor("sel_z")).toHaveLength(0)
  })
})

describe("🔑 serviceability verification — the only way an address becomes SERVICEABLE", () => {
  it("a fresh address is UNKNOWN with no verification timestamp", async () => {
    const addr = await createPickupAddress(knex, "sel_v1", ADDRESS)
    expect(addr.serviceability).toBe("UNKNOWN")
    expect(addr.verified_at).toBeNull()
  })

  it("a carrier's YES stamps verified_at and only then permits SERVICEABLE", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const { addr, outcome } = await verifiedAddressFor("sel_v2")

    expect(outcome?.serviceability).toBe("SERVICEABLE")
    expect(outcome?.verified_at).not.toBeNull()

    const stored = await pickupAddressById(knex, "sel_v2", addr.id)
    expect(stored?.serviceability).toBe("SERVICEABLE")
    expect(stored?.verified_at).not.toBeNull()
    // The recorded reason says a simulator answered. A SERVICEABLE row whose
    // provenance reads as a real carrier confirmation would be the lie.
    expect(stored?.serviceability_reason).toContain("SIMULATED")
  })

  it("a carrier's NO records NOT_SERVICEABLE and leaves verified_at null", async () => {
    registerCarrier(new MockPhCarrier({ unserviceable_provinces: ["Metro Manila"] }))
    const addr = await createPickupAddress(knex, "sel_v3", ADDRESS)
    const outcome = await verifyPickupAddress(knex, {
      seller_id: "sel_v3", address_id: addr.id, carrier_id: "mock_ph", destination: DEST,
      env: { NODE_ENV: "test", UBID_ALLOW_SIMULATED_VERIFICATION: "true" },
    })

    expect(outcome?.serviceability).toBe("NOT_SERVICEABLE")
    expect(outcome?.verified_at).toBeNull()
    expect(outcome?.serviceability_reason).toContain("outside the network")
  })

  it("editing a verified address revokes the confirmation, and booking refuses again", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
    const { addr } = await verifiedAddressFor("sel_v4")

    await client.query(
      `UPDATE ubid_seller_pickup_address
          SET street_address = '99 Narra St', serviceability = 'UNKNOWN',
              serviceability_reason = 'address edited', verified_at = NULL
        WHERE id = $1`, [addr.id]
    )

    await expect(svc.createFulfillment(
      fulfillmentData("sel_v4", "order_13"), ITEMS, orderFor("sel_v4", "order_13"), FULFILLMENT
    ))
      .rejects.toThrow(OriginNotServiceable)
    expect(await shipmentsFor("sel_v4")).toHaveLength(0)
  })

  it("⛔ an address EDITED while the carrier is answering is not stamped SERVICEABLE", async () => {
    // The answer describes the address as it stood when the question was asked.
    // An edit in that window has already reset the row to UNKNOWN, and writing
    // SERVICEABLE over it would re-confirm an address no courier has seen —
    // exactly the self-assertion the whole gate exists to refuse.
    const addr = await createPickupAddress(knex, "sel_toctou", ADDRESS)
    registerCarrier(new RacingCarrier(async () => {
      await updatePickupAddress(knex, "sel_toctou", addr.id, { street_address: "99 Narra St" })
    }))

    await expect(verifyPickupAddress(knex, {
      seller_id: "sel_toctou", address_id: addr.id, carrier_id: "mock_ph", destination: DEST,
      env: { NODE_ENV: "test", UBID_ALLOW_SIMULATED_VERIFICATION: "true" },
    })).rejects.toThrow(VerificationRefused)

    const stored = await pickupAddressById(knex, "sel_toctou", addr.id)
    expect(stored?.street_address).toBe("99 Narra St")
    expect(stored?.serviceability).toBe("UNKNOWN")
    expect(stored?.verified_at).toBeNull()
  })

  it("and an unedited address still verifies — the guard is not a blanket refusal", async () => {
    const addr = await createPickupAddress(knex, "sel_noedit", ADDRESS)
    registerCarrier(new RacingCarrier(async () => {}))
    const outcome = await verifyPickupAddress(knex, {
      seller_id: "sel_noedit", address_id: addr.id, carrier_id: "mock_ph", destination: DEST,
      env: { NODE_ENV: "test", UBID_ALLOW_SIMULATED_VERIFICATION: "true" },
    })
    expect(outcome?.serviceability).toBe("SERVICEABLE")
    expect(outcome?.verified_at).not.toBeNull()
  })

  it("another seller's address is not found, not forbidden", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const addr = await createPickupAddress(knex, "sel_owner", ADDRESS)
    const outcome = await verifyPickupAddress(knex, {
      seller_id: "sel_intruder", address_id: addr.id, carrier_id: "mock_ph", destination: DEST,
      env: { NODE_ENV: "test", UBID_ALLOW_SIMULATED_VERIFICATION: "true" },
    })
    expect(outcome).toBeNull()

    const untouched = await pickupAddressById(knex, "sel_owner", addr.id)
    expect(untouched?.serviceability).toBe("UNKNOWN")
  })

  it("a destination that is not routable is refused before a carrier is asked", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const addr = await createPickupAddress(knex, "sel_v5", ADDRESS)
    await expect(verifyPickupAddress(knex, {
      seller_id: "sel_v5", address_id: addr.id, carrier_id: "mock_ph",
      destination: { ...DEST, postal_code: "60" },
      env: { NODE_ENV: "test", UBID_ALLOW_SIMULATED_VERIFICATION: "true" },
    })).rejects.toThrow(OriginRejected)

    const stored = await pickupAddressById(knex, "sel_v5", addr.id)
    expect(stored?.serviceability).toBe("UNKNOWN")
  })
})

describe("⛔ verification cannot be faked, and refuses in production", () => {
  it("with no credentialed carrier registered, verification raises CarrierNotConnected", async () => {
    // Gate 1. This is production's actual state: no adapter is registered, so
    // there is nobody to ask and therefore nothing to record.
    bootstrapCarriers({ NODE_ENV: "production" })
    const addr = await createPickupAddress(knex, "sel_p1", ADDRESS)
    await expect(verifyPickupAddress(knex, {
      seller_id: "sel_p1", address_id: addr.id, carrier_id: "mock_ph", destination: DEST,
      env: { NODE_ENV: "production" },
    })).rejects.toThrow(CarrierNotConnected)

    const stored = await pickupAddressById(knex, "sel_p1", addr.id)
    expect(stored?.serviceability).toBe("UNKNOWN")
    expect(stored?.verified_at).toBeNull()
  })

  it("🔑 gate 2 is independent of the registry — a simulator forced in is STILL refused", async () => {
    // Registered by hand, bypassing the bootstrap entirely, which is how a
    // registration-only gate would be defeated.
    registerCarrier(new MockPhCarrier())
    const addr = await createPickupAddress(knex, "sel_p2", ADDRESS)
    await expect(verifyPickupAddress(knex, {
      seller_id: "sel_p2", address_id: addr.id, carrier_id: "mock_ph", destination: DEST,
      env: { NODE_ENV: "production", UBID_ALLOW_SIMULATED_VERIFICATION: "true" },
    })).rejects.toThrow(VerificationRefused)

    const stored = await pickupAddressById(knex, "sel_p2", addr.id)
    expect(stored?.serviceability).toBe("UNKNOWN")
    expect(stored?.verified_at).toBeNull()
  })

  it("a simulator is refused outside production too, without the explicit opt-in", async () => {
    registerCarrier(new MockPhCarrier())
    const addr = await createPickupAddress(knex, "sel_p3", ADDRESS)
    await expect(verifyPickupAddress(knex, {
      seller_id: "sel_p3", address_id: addr.id, carrier_id: "mock_ph", destination: DEST,
      env: { NODE_ENV: "development" },
    })).rejects.toThrow(VerificationRefused)
  })

  it("only the exact string 'true' opts in — not 1, yes or TRUE", () => {
    for (const v of ["1", "yes", "TRUE", "on", ""]) {
      expect(simulatedVerificationAllowed({
        NODE_ENV: "test", UBID_ALLOW_SIMULATED_VERIFICATION: v,
      }).allowed).toBe(false)
    }
    expect(simulatedVerificationAllowed({
      NODE_ENV: "test", UBID_ALLOW_SIMULATED_VERIFICATION: "true",
    }).allowed).toBe(true)
  })

  it("the production refusal holds regardless of casing", () => {
    for (const env of ["production", "PRODUCTION", "Production"]) {
      expect(simulatedVerificationAllowed({
        NODE_ENV: env, UBID_ALLOW_SIMULATED_VERIFICATION: "true",
      }).allowed).toBe(false)
    }
  })

  it("the refusal says what it is protecting, in terms an operator can act on", async () => {
    registerCarrier(new MockPhCarrier())
    const addr = await createPickupAddress(knex, "sel_p4", ADDRESS)
    try {
      await verifyPickupAddress(knex, {
        seller_id: "sel_p4", address_id: addr.id, carrier_id: "mock_ph", destination: DEST,
        env: { NODE_ENV: "production", UBID_ALLOW_SIMULATED_VERIFICATION: "true" },
      })
      throw new Error("expected a refusal")
    } catch (e) {
      expect((e as Error).message).toContain("NODE_ENV is production")
      expect((e as Error).message).toContain("no courier has confirmed")
    }
  })

  it("and the database is the last line — SERVICEABLE without verified_at is impossible", async () => {
    const addr = await createPickupAddress(knex, "sel_p5", ADDRESS)
    await expect(client.query(
      `UPDATE ubid_seller_pickup_address SET serviceability = 'SERVICEABLE' WHERE id = $1`,
      [addr.id]
    )).rejects.toThrow(/ubid_spa_serviceable_verified_ck/)
  })
})

describe("🔑 partial fulfilment — one order, several parcels", () => {
  it("two fulfilments of ONE order get two waybills, not one shared one", async () => {
    // Keyed on (order, seller) alone the second fulfillment collides with the
    // first and is handed its AWB: one waybill for two boxes.
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
    await verifiedAddressFor("sel_partial")

    const data = fulfillmentData("sel_partial", "order_20")
    const order = orderFor("sel_partial", "order_20")
    const first = await svc.createFulfillment(data, ITEMS, order, { id: "ful_20a" }) as
      { data: Record<string, unknown> }
    const second = await svc.createFulfillment(data, ITEMS, order, { id: "ful_20b" }) as
      { data: Record<string, unknown> }

    expect(second.data.awb).not.toBe(first.data.awb)
    expect(second.data.ubid_shipment_id).not.toBe(first.data.ubid_shipment_id)
    expect(await shipmentsFor("sel_partial")).toHaveLength(2)
  })

  it("a retry of the SAME fulfillment still returns the one waybill", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
    await verifiedAddressFor("sel_partial2")

    const data = fulfillmentData("sel_partial2", "order_21")
    const order = orderFor("sel_partial2", "order_21")
    const first = await svc.createFulfillment(data, ITEMS, order, { id: "ful_21" }) as
      { data: Record<string, unknown> }
    const retry = await svc.createFulfillment(data, ITEMS, order, { id: "ful_21" }) as
      { data: Record<string, unknown> }

    expect(retry.data.awb).toBe(first.data.awb)
    expect(await shipmentsFor("sel_partial2")).toHaveLength(1)
  })

  it("refuses when Medusa's fulfillment carries no id, and writes nothing", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
    await verifiedAddressFor("sel_noful")

    await expect(svc.createFulfillment(
      fulfillmentData("sel_noful", "order_22"), ITEMS, orderFor("sel_noful", "order_22"), {}
    )).rejects.toThrow(/fulfillment id/)
    expect(await shipmentsFor("sel_noful")).toHaveLength(0)
  })
})

describe("🔑 cancellation — the carrier and uBid's own row move together", () => {
  const bookOne = async (seller_id: string, order_id: string, ful = "ful_cancel") => {
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
    await verifiedAddressFor(seller_id)
    const res = await svc.createFulfillment(
      fulfillmentData(seller_id, order_id), ITEMS, orderFor(seller_id, order_id), { id: ful }
    ) as { data: Record<string, unknown> }
    return { svc, res }
  }

  it("cancelFulfillment moves the shipment to CANCELLED, not just the waybill", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const { svc, res } = await bookOne("sel_cancel", "order_16")
    expect((await shipmentsFor("sel_cancel"))[0].state).toBe("BOOKED")

    await svc.cancelFulfillment(res.data)

    const rows = await shipmentsFor("sel_cancel")
    expect(rows).toHaveLength(1)
    expect(rows[0].state).toBe("CANCELLED")
    expect(rows[0].cancelled_at).not.toBeNull()
  })

  it("⛔ and a retry is never handed the cancelled waybill", async () => {
    // Medusa runs cancelFulfillment as workflow COMPENSATION, so this is the
    // FAILURE path. A row left BOOKED keeps the idempotency key pointing at a
    // waybill the courier has already killed, and the next attempt ships
    // against it.
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const { svc, res } = await bookOne("sel_recancel", "order_17", "ful_17")
    await svc.cancelFulfillment(res.data)

    await expect(svc.createFulfillment(
      fulfillmentData("sel_recancel", "order_17"), ITEMS,
      orderFor("sel_recancel", "order_17"), { id: "ful_17" }
    )).rejects.toThrow(ShipmentCancelled)

    const rows = await shipmentsFor("sel_recancel")
    expect(rows).toHaveLength(1)
    expect(rows[0].state).toBe("CANCELLED")
  })

  it("a cancel the carrier REFUSES leaves the row BOOKED", async () => {
    // uBid never records a cancellation the courier did not make: the parcel is
    // on a van, and a CANCELLED row would tell the seller it is not.
    const carrier = new MockPhCarrier()
    registerCarrier(carrier)
    const { svc, res } = await bookOne("sel_pickedup", "order_18", "ful_18")
    carrier.markPickedUp(res.data.awb as string)

    await expect(svc.cancelFulfillment(res.data)).rejects.toThrow(/already picked up/)
    expect((await shipmentsFor("sel_pickedup"))[0].state).toBe("BOOKED")
  })

  it("finds the row from the waybill alone when no shipment id was carried", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const { svc, res } = await bookOne("sel_awbonly", "order_19", "ful_19")

    await svc.cancelFulfillment({ awb: res.data.awb })

    expect((await shipmentsFor("sel_awbonly"))[0].state).toBe("CANCELLED")
  })

  it("an unconnected carrier refuses to cancel before a row is touched", async () => {
    const svc = new UbidCarrierFulfillmentService(container, {})
    await expect(svc.cancelFulfillment({ awb: "AWB1" })).rejects.toThrow(CarrierNotConnected)
  })

  it("nothing booked is nothing to cancel, and needs no database", async () => {
    bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
    const svc = new UbidCarrierFulfillmentService(null, { carrier: "mock_ph" })
    await expect(svc.cancelFulfillment({})).resolves.toEqual({})
  })
})
