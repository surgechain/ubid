/**
 * ⚠️ NEW — NOT RUN. Written for the supervisor to execute; this agent is under
 * an explicit instruction not to run tests, builds or a Medusa boot.
 *
 * F-30 · The parcel is REBUILT from the database on both carrier-facing paths.
 *
 * The gate's measurement attestation is a module-private Symbol, and the two
 * production entry points receive their input as JSON — `calculatePrice` from
 * Medusa's shipping-option calculation context, `createFulfillment` from the
 * shipping method's JSONB `data`. A Symbol does not survive serialisation, so
 * before this change:
 *
 *   - carrier-rated pricing could not price even a CORRECTLY measured variant,
 *     because the parcel it was handed could never carry the attestation; and
 *   - booking took `ubid_parcel` off caller-influenced `data`, so an
 *     understated weight became a quote the carrier will not honour and a
 *     difference somebody eats at pickup.
 *
 * Both methods now read (seller_id, items) — identifiers, which are checkable —
 * and build the parcel themselves through `parcelForSellerShipment`. The Symbol
 * then only ever travels in-process, which is the one place it means anything.
 *
 * Four claims, stated as tests:
 *   1. a JSON parcel from a caller is IGNORED on both paths;
 *   2. a correctly measured variant now PRICES and BOOKS (the positive control
 *      — a gate that refuses everything is indistinguishable from a broken
 *      rate call);
 *   3. an unmeasured variant is still REFUSED, with nothing written;
 *   4. measurements stay seller-scoped — seller A's missing row does not block
 *      seller B on the same variant.
 */

import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { Client } from "pg"
import fs from "fs"
import path from "path"

import {
  UbidCarrierFulfillmentService,
} from "../../../modules/ubid-fulfillment/services/ubid-carrier-fulfillment"
import { bootstrapCarriers } from "../../../modules/ubid-fulfillment/bootstrap"
import { CarrierNotConnected, clearCarriers } from "../carrier/base"
import { OriginNotServiceable } from "../origin"
import { ShipmentItemsUnresolved, VariantNotMeasured } from "../quote"
import { createPickupAddress, upsertVariantShipping } from "../repo"
import { verifyPickupAddress } from "../verification"
import type { Destination, PickupOrigin, SqlRunner } from "../types"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_parcelrebuild_test_${Date.now()}`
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

/** Counts every connection the provider resolves, so "before any DB read" is provable. */
let resolves = 0
const container = {
  resolve: (key: string) => {
    if (key !== ContainerRegistrationKeys.PG_CONNECTION) return undefined
    resolves++
    return knex
  },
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
const ORIGIN: PickupOrigin = { seller_id: "sel_a", ...ADDRESS }
const DEST: Destination = {
  country_code: "ph", region: "Region VII", province: "Cebu",
  city_municipality: "Cebu City", barangay: "Barangay Lahug",
  street_address: "9 Salinas Drive", postal_code: "6000",
  contact_name: "Maria Santos", contact_phone: "+639181234567",
}
const ORDER_ADDRESS = {
  first_name: "Maria", last_name: "Santos", phone: "+639181234567",
  address_1: DEST.street_address, city: DEST.city_municipality,
  province: DEST.province, postal_code: DEST.postal_code, country_code: "ph",
  metadata: { region: DEST.region, barangay: DEST.barangay },
}

/** The shared variant: offered by both sellers, as 193 of 250 live variants are. */
const SHOE = "var_shoe"
const BAG = "var_bag"
const SHOE_LINE = "li_shoe"
const BAG_LINE = "li_bag"

/**
 * The arithmetic every assertion below rests on, written out so a changed
 * number is a visible decision rather than a re-recorded expectation:
 *
 *   shoe  900 g, 330×220×130 mm → volumetric ⌈9 438 000 / 3500⌉ = 2697 g
 *                                 chargeable max(900, 2697)      = 2697 g
 *   bag   500 g, 200×150×100 mm → volumetric ⌈3 000 000 / 3500⌉ =  858 g
 *                                 chargeable max(500, 858)       =  858 g
 *   both  1400 g, 330×220×230   → volumetric ⌈16 698 000 / 3500⌉ = 4771 g
 *   3×shoe 2700 g, 330×220×390  → volumetric ⌈28 314 000 / 3500⌉ = 8090 g
 *
 * The mock carrier charges 8500 + (⌈chargeable_g / 1000⌉ − 1) × 3000.
 */
const SHOE_CHARGEABLE = 2697
const BAG_CHARGEABLE = 858
const BOTH_CHARGEABLE = 4771
const THREE_SHOES_CHARGEABLE = 8090
const priceFor = (chargeable_grams: number) =>
  8500 + (Math.ceil(chargeable_grams / 1000) - 1) * 3000

const measureShoe = (seller_id: string) =>
  upsertVariantShipping(knex, {
    seller_id, variant_id: SHOE,
    weight_grams: 900, length_mm: 330, width_mm: 220, height_mm: 130,
    source: "SELLER", source_ref: seller_id,
  })

const measureBag = (seller_id: string) =>
  upsertVariantShipping(knex, {
    seller_id, variant_id: BAG,
    weight_grams: 500, length_mm: 200, width_mm: 150, height_mm: 100,
    source: "SELLER", source_ref: seller_id,
  })

/**
 * A parcel exactly as a caller can actually present one: JSON. Understated on
 * purpose — 1 g of a 2697 g box — because an understatement is the loss this
 * change exists to prevent.
 */
const UNDERSTATED_JSON = JSON.parse(JSON.stringify({
  weight_grams: 1, length_mm: 1, width_mm: 1, height_mm: 1,
  chargeable_weight_grams: 1,
}))

/** The cart context Medusa hands `calculatePrice`, minus any parcel. */
const cartContext = (
  lines: Array<Record<string, unknown>>, over: Record<string, unknown> = {}
) => ({
  ubid_origin: ORIGIN,
  ubid_destination: DEST,
  items: lines,
  currency_code: "php",
  ...over,
})

const shoeLine = (seller_id: string, quantity = 1) =>
  ({ variant_id: SHOE, quantity, offer: { seller_id } })

const orderFor = (
  seller_id: string, order_id: string, items: Array<Record<string, unknown>>
) => ({
  id: order_id,
  seller_id,
  currency_code: "php",
  items,
  shipping_address: ORDER_ADDRESS,
})

const bookingData = (over: Record<string, unknown> = {}) => ({
  service_code: "STD",
  currency_code: "php",
  ...over,
})

const shipmentsFor = async (seller_id: string) =>
  (await client.query(`SELECT * FROM ubid_shipment WHERE seller_id = $1`, [seller_id])).rows

/** An address carried through the real verification path — the F-31 precondition. */
const readyToShip = async (seller_id: string) => {
  // The carrier has to be reachable to be asked, and verification is the only
  // way an address becomes SERVICEABLE.
  bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
  const addr = await createPickupAddress(knex, seller_id, ADDRESS)
  await verifyPickupAddress(knex, {
    seller_id, address_id: addr.id, carrier_id: "mock_ph", destination: DEST,
    env: { NODE_ENV: "test", UBID_ALLOW_SIMULATED_VERIFICATION: "true" },
  })
  return addr
}

const provider = () => {
  bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
  return new UbidCarrierFulfillmentService(container, { carrier: "mock_ph" })
}

beforeAll(async () => {
  const a = conn("postgres")
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()
  client = conn(DB)
  await client.connect()
  await client.query(fs.readFileSync(path.join(MIGRATIONS, "2026-09-04-ubid-shipping.sql"), "utf8"))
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
  resolves = 0
  await client.query(
    "TRUNCATE ubid_shipment, ubid_shipment_event, ubid_seller_pickup_address, ubid_variant_shipping"
  )
})
afterEach(() => clearCarriers())

describe("🔑 calculatePrice · the parcel is READ from the seller's rows, never received", () => {
  it("POSITIVE CONTROL — a correctly measured variant now prices", async () => {
    // The defect this closes: with the parcel arriving as JSON, the F-30 Symbol
    // could never be present, so this path refused a measured variant forever.
    await measureShoe("sel_a")
    const svc = provider()

    const res = await svc.calculatePrice(
      { service_code: "STD" }, {}, cartContext([shoeLine("sel_a")])
    )

    expect(res.calculated_amount).toBe(priceFor(SHOE_CHARGEABLE))
    expect(res.calculated_amount).toBe(14500)
  })

  it("⛔ a JSON-round-tripped parcel from the caller is IGNORED, not trusted", async () => {
    // Same cart, with a 1 g parcel on the context. If the caller's numbers were
    // used at all the price would be the 8500 g floor, not the measured box.
    await measureShoe("sel_a")
    const svc = provider()

    const res = await svc.calculatePrice({ service_code: "STD" }, {},
      cartContext([shoeLine("sel_a")], { ubid_parcel: UNDERSTATED_JSON })
    )

    expect(res.calculated_amount).toBe(priceFor(SHOE_CHARGEABLE))
  })

  it("⛔ an INFLATED caller parcel does not move the price either", async () => {
    // Over-stating is not safe just because it costs the buyer more: it is
    // still a price for a box nobody measured.
    await measureShoe("sel_a")
    const svc = provider()

    const res = await svc.calculatePrice({ service_code: "STD" }, {},
      cartContext([shoeLine("sel_a")], {
        ubid_parcel: JSON.parse(JSON.stringify({
          weight_grams: 50_000, length_mm: 900, width_mm: 900, height_mm: 900,
          chargeable_weight_grams: 208_286,
        })),
      })
    )

    expect(res.calculated_amount).toBe(priceFor(SHOE_CHARGEABLE))
  })

  it("an UNMEASURED variant is still refused — a supplied parcel does not unblock it", async () => {
    const svc = provider()

    await expect(svc.calculatePrice({ service_code: "STD" }, {},
      cartContext([shoeLine("sel_a")], { ubid_parcel: UNDERSTATED_JSON })
    )).rejects.toThrow(VariantNotMeasured)

    try {
      await svc.calculatePrice({ service_code: "STD" }, {}, cartContext([shoeLine("sel_a")]))
      throw new Error("the gate did not refuse")
    } catch (e) {
      const blocked = (e as VariantNotMeasured).blocked
      expect(blocked[0].variant_id).toBe(SHOE)
      expect(blocked[0].missing).toEqual(
        ["weight_grams", "length_mm", "width_mm", "height_mm"]
      )
    }
  })

  it("a partially measured variant is refused — a weight is not a parcel", async () => {
    // What a Shopify import leaves behind: grams, no dimensions.
    await upsertVariantShipping(knex, {
      seller_id: "sel_a", variant_id: SHOE, weight_grams: 900, source: "IMPORT_SHOPIFY",
    })
    const svc = provider()
    await expect(svc.calculatePrice({ service_code: "STD" }, {},
      cartContext([shoeLine("sel_a")])
    )).rejects.toThrow(VariantNotMeasured)
  })

  it("quantity multiplies the box rather than pricing one of three", async () => {
    await measureShoe("sel_a")
    const svc = provider()
    const res = await svc.calculatePrice({ service_code: "STD" }, {},
      cartContext([shoeLine("sel_a", 3)])
    )
    expect(res.calculated_amount).toBe(priceFor(THREE_SHOES_CHARGEABLE))
  })

  it("two measured lines are rated as ONE box, not two", async () => {
    await measureShoe("sel_a")
    await measureBag("sel_a")
    const svc = provider()
    const res = await svc.calculatePrice({ service_code: "STD" }, {},
      cartContext([shoeLine("sel_a"), { variant_id: BAG, quantity: 1, offer: { seller_id: "sel_a" } }])
    )
    expect(res.calculated_amount).toBe(priceFor(BOTH_CHARGEABLE))
    expect(res.calculated_amount).not.toBe(
      priceFor(SHOE_CHARGEABLE) + priceFor(BAG_CHARGEABLE)
    )
  })

  it("⛔ the F-34 gate still refuses an unconnected carrier FIRST — before any DB read", async () => {
    await measureShoe("sel_a")
    const svc = new UbidCarrierFulfillmentService(container, { carrier: "jt_ph" })
    await expect(svc.calculatePrice({ service_code: "STD" }, {},
      cartContext([shoeLine("sel_a")])
    )).rejects.toThrow(CarrierNotConnected)
    // Not "it also failed": no connection was ever resolved, so no measurement
    // was read and no row was touched on the way to the refusal.
    expect(resolves).toBe(0)
  })
})

describe("🔑 calculatePrice is SELLER-SCOPED · 193 of 250 variants are offered by 2-5 sellers", () => {
  it("seller A's MISSING measurement does not block seller B pricing the same variant", async () => {
    await measureShoe("sel_b")
    const svc = provider()

    const b = await svc.calculatePrice({ service_code: "STD" }, {},
      cartContext([shoeLine("sel_b")], { ubid_origin: { ...ORIGIN, seller_id: "sel_b" } })
    )
    expect(b.calculated_amount).toBe(priceFor(SHOE_CHARGEABLE))

    // 🔑 And A still cannot: two sellers ship the same shoe in different boxes.
    await expect(svc.calculatePrice({ service_code: "STD" }, {},
      cartContext([shoeLine("sel_a")])
    )).rejects.toThrow(VariantNotMeasured)
  })

  it("⛔ naming a seller cannot borrow their measurements for someone else's lines", async () => {
    // `ubid_seller_id` may only NARROW a multi-seller cart to the lines that
    // already say they are that seller's. Asserting it over B's lines selects
    // nothing, rather than reading A's rows for B's box.
    await measureShoe("sel_a")
    const svc = provider()
    await expect(svc.calculatePrice({ service_code: "STD" }, {},
      cartContext([shoeLine("sel_b")], { ubid_seller_id: "sel_a" })
    )).rejects.toThrow(ShipmentItemsUnresolved)
  })

  it("narrowing a two-seller cart prices only that seller's own line", async () => {
    await measureShoe("sel_a")
    await measureBag("sel_b")
    const svc = provider()
    const res = await svc.calculatePrice({ service_code: "STD" }, {},
      cartContext(
        [shoeLine("sel_a"), { variant_id: BAG, quantity: 1, offer: { seller_id: "sel_b" } }],
        { ubid_seller_id: "sel_a" }
      )
    )
    expect(res.calculated_amount).toBe(priceFor(SHOE_CHARGEABLE))
  })
})

describe("🔑 createFulfillment · the parcel BOOKED is the parcel measured", () => {
  it("books a measured variant, and the row carries the DB-derived weight", async () => {
    await measureShoe("sel_book")
    await readyToShip("sel_book")
    const svc = provider()

    const res = await svc.createFulfillment(
      bookingData(),
      [{ line_item_id: SHOE_LINE, quantity: 1 }],
      orderFor("sel_book", "order_1", [{ id: SHOE_LINE, variant_id: SHOE, quantity: 1 }]),
      { id: "ful_1" }
    ) as { data: Record<string, unknown> }

    expect(res.data.awb).toMatch(/^MOCKPH/)
    const rows = await shipmentsFor("sel_book")
    expect(rows).toHaveLength(1)
    expect(rows[0].state).toBe("BOOKED")
    expect(rows[0].declared_weight_grams).toBe(SHOE_CHARGEABLE)
  })

  it("⛔ an understated parcel on `data` never reaches the carrier or the row", async () => {
    // `data` is the shipping method's JSONB, which originates in the buyer's
    // checkout selection. An understated weight here was a quote the carrier
    // would not honour, and the difference landed on whoever was nearest.
    await measureShoe("sel_lie")
    await readyToShip("sel_lie")
    const svc = provider()

    const res = await svc.createFulfillment(
      bookingData({ ubid_parcel: UNDERSTATED_JSON }),
      [{ line_item_id: SHOE_LINE, quantity: 1 }],
      orderFor("sel_lie", "order_2", [{ id: SHOE_LINE, variant_id: SHOE, quantity: 1 }]),
      { id: "ful_2" }
    ) as { data: Record<string, unknown> }

    const rows = await shipmentsFor("sel_lie")
    expect(rows[0].declared_weight_grams).toBe(SHOE_CHARGEABLE)
    // The carrier's own view of the box, not the caller's.
    expect(rows[0].charged_weight_grams).toBe(SHOE_CHARGEABLE)
    // And the ignored parcel is not echoed back onto the fulfillment, where
    // support would later read it as the weight the carrier agreed to.
    expect(res.data.ubid_parcel).toBeUndefined()
  })

  it("an UNMEASURED variant refuses the booking, and no shipment row is written", async () => {
    await readyToShip("sel_unmeasured")
    const svc = provider()

    await expect(svc.createFulfillment(
      bookingData({ ubid_parcel: UNDERSTATED_JSON }),
      [{ line_item_id: SHOE_LINE, quantity: 1 }],
      orderFor("sel_unmeasured", "order_3", [{ id: SHOE_LINE, variant_id: SHOE, quantity: 1 }]),
      { id: "ful_3" }
    )).rejects.toThrow(VariantNotMeasured)

    // No DRAFT, no BOOKING, nothing: the refusal is ahead of every write.
    expect(await shipmentsFor("sel_unmeasured")).toHaveLength(0)
  })

  it("⛔ the F-31 origin gate still runs BEFORE anything is written", async () => {
    // Measured, but the address has never been confirmed by a carrier.
    await measureShoe("sel_noorigin")
    await createPickupAddress(knex, "sel_noorigin", ADDRESS)
    const svc = provider()

    await expect(svc.createFulfillment(
      bookingData(),
      [{ line_item_id: SHOE_LINE, quantity: 1 }],
      orderFor("sel_noorigin", "order_4", [{ id: SHOE_LINE, variant_id: SHOE, quantity: 1 }]),
      { id: "ful_4" }
    )).rejects.toThrow(OriginNotServiceable)
    expect(await shipmentsFor("sel_noorigin")).toHaveLength(0)
  })

  it("🔑 a partial fulfilment ships the items in THIS box, not the whole order", async () => {
    // Medusa fulfils partially. A parcel rated on the order's full weight is
    // wrong for every one of its boxes.
    await measureShoe("sel_partial")
    await measureBag("sel_partial")
    await readyToShip("sel_partial")
    const svc = provider()

    const order = orderFor("sel_partial", "order_5", [
      { id: SHOE_LINE, variant_id: SHOE, quantity: 1 },
      { id: BAG_LINE, variant_id: BAG, quantity: 1 },
    ])

    await svc.createFulfillment(
      bookingData(), [{ line_item_id: SHOE_LINE, quantity: 1 }], order, { id: "ful_5a" }
    )
    await svc.createFulfillment(
      bookingData(), [{ line_item_id: BAG_LINE, quantity: 1 }], order, { id: "ful_5b" }
    )

    const rows = await shipmentsFor("sel_partial")
    expect(rows.map((r) => r.declared_weight_grams).sort((a, b) => a - b))
      .toEqual([BAG_CHARGEABLE, SHOE_CHARGEABLE])
    // Neither box was rated as the whole order.
    expect(rows.map((r) => r.declared_weight_grams)).not.toContain(BOTH_CHARGEABLE)
  })

  it("one line item reserved across two inventory items is ONE pair of shoes", async () => {
    // Medusa emits a fulfillment row per reserved inventory item for the same
    // line. Summing them would book a second shoe that is not in the box.
    await measureShoe("sel_reserve")
    await readyToShip("sel_reserve")
    const svc = provider()

    await svc.createFulfillment(
      bookingData(),
      [
        { line_item_id: SHOE_LINE, quantity: 1, inventory_item_id: "inv_1" },
        { line_item_id: SHOE_LINE, quantity: 1, inventory_item_id: "inv_2" },
      ],
      orderFor("sel_reserve", "order_6", [{ id: SHOE_LINE, variant_id: SHOE, quantity: 1 }]),
      { id: "ful_6" }
    )

    const rows = await shipmentsFor("sel_reserve")
    expect(rows[0].declared_weight_grams).toBe(SHOE_CHARGEABLE)
  })

  it("refuses when the order does not carry the line this fulfillment names", async () => {
    // The variant lives on the order; without it there is nothing to look a
    // measurement up by, and guessing one here would guess a weight.
    await measureShoe("sel_orphanline")
    await readyToShip("sel_orphanline")
    const svc = provider()

    await expect(svc.createFulfillment(
      bookingData(),
      [{ line_item_id: "li_unknown", quantity: 1 }],
      orderFor("sel_orphanline", "order_7", [{ id: SHOE_LINE, variant_id: SHOE, quantity: 1 }]),
      { id: "ful_7" }
    )).rejects.toThrow(/measured parcel/)
    expect(await shipmentsFor("sel_orphanline")).toHaveLength(0)
  })

  it("seller A's missing measurement does not block seller B booking the same variant", async () => {
    await measureShoe("sel_b2")
    await readyToShip("sel_b2")
    await readyToShip("sel_a2")
    const svc = provider()

    const items = [{ line_item_id: SHOE_LINE, quantity: 1 }]
    const lines = [{ id: SHOE_LINE, variant_id: SHOE, quantity: 1 }]

    const booked = await svc.createFulfillment(
      bookingData(), items, orderFor("sel_b2", "order_8", lines), { id: "ful_8" }
    ) as { data: Record<string, unknown> }
    expect(booked.data.awb).toMatch(/^MOCKPH/)

    await expect(svc.createFulfillment(
      bookingData(), items, orderFor("sel_a2", "order_9", lines), { id: "ful_9" }
    )).rejects.toThrow(VariantNotMeasured)

    expect(await shipmentsFor("sel_b2")).toHaveLength(1)
    expect(await shipmentsFor("sel_a2")).toHaveLength(0)
  })
})
