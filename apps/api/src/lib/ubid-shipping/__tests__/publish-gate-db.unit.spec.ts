/**
 * F-30 · The publish-time gate, against a real database.
 *
 * The card owes "a publish-time gate: a variant with no weight cannot be
 * published to a carrier-rated shipping option". These are the four claims that
 * makes, stated as tests:
 *
 *   1. an unmeasured variant is REFUSED for a carrier-rated option;
 *   2. another seller measuring the same variant does NOT unblock this one,
 *      and does not block them either — 193 of 250 live variants are offered by
 *      2-5 sellers;
 *   3. a manual / flat option keeps working, measured or not — 62 existing
 *      orders were fulfilled through that path;
 *   4. a fully measured variant PUBLISHES. A gate that refuses everything is
 *      indistinguishable from a broken rate call, so the positive control is
 *      load-bearing.
 *
 * Measurements here are NULL, never 0, because that is what the 250 live rows
 * actually hold — a gate written against `weight = 0` would match nothing.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { clearCarriers, getCarrier, registerCarrier } from "../carrier/base"
import { MockPhCarrier } from "../carrier/mock-ph"
import { UnmeasuredParcel, SellerMeasurementConflict, attestationOf } from "../measured-parcel"
import {
  assertOptionSellable, isCarrierRatedOption, parcelForSellerShipment,
  quoteForSellerShipment, quoteShipment, VariantNotMeasured,
} from "../quote"
import * as shippingLib from "../index"
import {
  shippabilitySummary, shippabilityWorklist, upsertVariantShipping,
  variantShippingForSeller,
} from "../repo"
import { combineParcels, toParcel } from "../shippability"
import type { Destination, Parcel, PickupOrigin } from "../types"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_pubgate_test_${Date.now()}`
let client: Client

const conn = (database: string) =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })

const knex = {
  raw: async <R = Record<string, unknown>>(sql: string, binds: Record<string, unknown> = {}) => {
    const names: string[] = []
    const text = sql.replace(/(?<!:):(\w+)/g, (_m, name: string) => {
      names.push(name)
      return `$${names.length}`
    })
    const res = await client.query(text, names.map((n) => binds[n]))
    return { rows: res.rows as R[] }
  },
}

const ORIGIN: PickupOrigin = {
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

const DEST: Destination = {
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

const CARRIER_OPTION = { provider_id: "ubid-carrier_mock-ph", price_type: "calculated" }
const MANUAL_OPTION = { provider_id: "manual_manual", price_type: "flat" }

/** The shared variant: offered by both sellers, as 193 live variants are. */
const SHARED = "var_shared"

const offer = async (seller_id: string, variant_id: string) =>
  client.query(
    `INSERT INTO offer (id, seller_id, variant_id) VALUES ($1, $2, $3)`,
    [`off_${seller_id}_${variant_id}`, seller_id, variant_id]
  )

const measure = (seller_id: string, variant_id: string) =>
  upsertVariantShipping(knex, {
    seller_id, variant_id,
    weight_grams: 900, length_mm: 330, width_mm: 220, height_mm: 130,
    source: "SELLER",
  })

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
  await client.query(`CREATE TABLE offer (
    id text PRIMARY KEY, seller_id text NOT NULL, variant_id text NOT NULL,
    deleted_at timestamptz
  )`)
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
  await client.query("TRUNCATE ubid_variant_shipping, offer")
  await offer("sel_a", SHARED)
  await offer("sel_b", SHARED)
})

afterEach(() => clearCarriers())

describe("the gate · an unmeasured variant cannot reach a carrier-rated option", () => {
  it("REFUSES to build a parcel, and names every missing measurement", async () => {
    // The live state: no row at all for this seller. NULL, not zero.
    expect((await variantShippingForSeller(knex, "sel_a", [SHARED])).size).toBe(0)

    await expect(
      parcelForSellerShipment(knex, { seller_id: "sel_a", items: [{ variant_id: SHARED }] })
    ).rejects.toThrow(VariantNotMeasured)

    try {
      await parcelForSellerShipment(knex, { seller_id: "sel_a", items: [{ variant_id: SHARED }] })
      throw new Error("the gate did not refuse")
    } catch (e) {
      const blocked = (e as VariantNotMeasured).blocked
      expect(blocked).toHaveLength(1)
      expect(blocked[0].variant_id).toBe(SHARED)
      expect(blocked[0].missing).toEqual(
        ["weight_grams", "length_mm", "width_mm", "height_mm"]
      )
    }
  })

  it("a partially measured variant is still refused — a weight is not a parcel", async () => {
    // What a Shopify import produces: grams, no dimensions. For a light bulky
    // parcel volumetric is the number that bills, so this must not pass.
    await upsertVariantShipping(knex, {
      seller_id: "sel_a", variant_id: SHARED, weight_grams: 900, source: "IMPORT_SHOPIFY",
    })
    try {
      await parcelForSellerShipment(knex, { seller_id: "sel_a", items: [{ variant_id: SHARED }] })
      throw new Error("the gate did not refuse")
    } catch (e) {
      expect((e as VariantNotMeasured).blocked[0].missing)
        .toEqual(["length_mm", "width_mm", "height_mm"])
    }
  })

  it("refuses the WHOLE shipment when one of several items is unmeasured", async () => {
    await offer("sel_a", "var_measured")
    await measure("sel_a", "var_measured")
    await expect(parcelForSellerShipment(knex, {
      seller_id: "sel_a",
      items: [{ variant_id: "var_measured" }, { variant_id: SHARED }],
    })).rejects.toThrow(VariantNotMeasured)
  })

  it("refuses at the option-selection boundary, not only deep in rating", async () => {
    await expect(assertOptionSellable(knex, {
      option: CARRIER_OPTION, seller_id: "sel_a", items: [{ variant_id: SHARED }],
    })).rejects.toThrow(VariantNotMeasured)
  })

  it("refuses the live rating path end to end", async () => {
    registerCarrier(new MockPhCarrier())
    await expect(quoteForSellerShipment(knex, {
      seller_id: "sel_a", carrier_id: "mock_ph", option: CARRIER_OPTION,
      origin: ORIGIN, destination: DEST, items: [{ variant_id: SHARED }],
      currency_code: "php",
    })).rejects.toThrow(VariantNotMeasured)
  })

  it("does not quietly answer with a FALLBACK when the variant is unmeasured", async () => {
    // A fallback exists for a carrier that cannot be reached. It is not a
    // licence to price a parcel nobody measured — that would look to the buyer
    // exactly like a working quote.
    registerCarrier(new MockPhCarrier())
    await expect(quoteForSellerShipment(knex, {
      seller_id: "sel_a", carrier_id: "mock_ph", option: CARRIER_OPTION,
      origin: ORIGIN, destination: DEST, items: [{ variant_id: SHARED }],
      currency_code: "php",
      fallback: { service_code: "FLAT", service_name: "Std", amount_minor: 9900, currency_code: "php" },
    })).rejects.toThrow(VariantNotMeasured)
  })
})

describe("the gate · POSITIVE CONTROL — a measured variant publishes", () => {
  it("builds a parcel, attested to the seller who measured it", async () => {
    await measure("sel_a", SHARED)
    const parcel = await parcelForSellerShipment(knex, {
      seller_id: "sel_a", items: [{ variant_id: SHARED }],
    })
    expect(parcel.weight_grams).toBe(900)
    // 33 x 22 x 13 cm bills on volume, not on its 900 g.
    expect(parcel.chargeable_weight_grams).toBe(2697)
    expect(attestationOf(parcel)).toEqual({ seller_id: "sel_a", variant_ids: [SHARED] })
  })

  it("quotes a real price through the carrier", async () => {
    await measure("sel_a", SHARED)
    registerCarrier(new MockPhCarrier())
    const res = await quoteForSellerShipment(knex, {
      seller_id: "sel_a", carrier_id: "mock_ph", option: CARRIER_OPTION,
      origin: ORIGIN, destination: DEST, items: [{ variant_id: SHARED }],
      currency_code: "php",
    })
    expect(res.carrier_rated).toBe(true)
    expect(res.quotes).not.toBeNull()
    expect(res.quotes!.length).toBeGreaterThan(0)
    expect(res.quotes![0].amount_minor).toBeGreaterThan(0)
    expect(res.quotes![0].is_fallback).toBe(false)
  })

  it("multiplies quantity into the parcel rather than rating one of three", async () => {
    await measure("sel_a", SHARED)
    const parcel = await parcelForSellerShipment(knex, {
      seller_id: "sel_a", items: [{ variant_id: SHARED, quantity: 3 }],
    })
    expect(parcel.weight_grams).toBe(2700)
    expect(parcel.height_mm).toBe(390)
  })

  it("still refuses a measured variant when the ORIGIN is a half-address", async () => {
    // quote.ts never consulted origin.ts before this card; rating against an
    // address with no barangay prices a pickup no PH courier can route.
    await measure("sel_a", SHARED)
    registerCarrier(new MockPhCarrier())
    await expect(quoteForSellerShipment(knex, {
      seller_id: "sel_a", carrier_id: "mock_ph", option: CARRIER_OPTION,
      origin: { ...ORIGIN, barangay: "" }, destination: DEST,
      items: [{ variant_id: SHARED }], currency_code: "php",
    })).rejects.toThrow(/barangay/)
  })
})

describe("the gate is SELLER-SCOPED · 193 of 250 variants are offered by 2-5 sellers", () => {
  it("seller B measuring the shared variant does NOT unblock seller A", async () => {
    await measure("sel_b", SHARED)

    // B can sell it.
    const b = await parcelForSellerShipment(knex, {
      seller_id: "sel_b", items: [{ variant_id: SHARED }],
    })
    expect(b.weight_grams).toBe(900)

    // 🔑 A still cannot: two sellers ship the same variant in different boxes.
    await expect(parcelForSellerShipment(knex, {
      seller_id: "sel_a", items: [{ variant_id: SHARED }],
    })).rejects.toThrow(VariantNotMeasured)
  })

  it("seller A's MISSING measurement does not block seller B's offer", async () => {
    await measure("sel_b", SHARED)
    registerCarrier(new MockPhCarrier())
    const res = await quoteForSellerShipment(knex, {
      seller_id: "sel_b", carrier_id: "mock_ph", option: CARRIER_OPTION,
      origin: { ...ORIGIN, seller_id: "sel_b" }, destination: DEST,
      items: [{ variant_id: SHARED }], currency_code: "php",
    })
    expect(res.quotes![0].amount_minor).toBeGreaterThan(0)
  })

  it("a parcel measured by one seller cannot be BOOKED for another", async () => {
    await measure("sel_b", SHARED)
    const parcel = await parcelForSellerShipment(knex, {
      seller_id: "sel_b", items: [{ variant_id: SHARED }],
    })
    registerCarrier(new MockPhCarrier())
    await expect(getCarrier("mock_ph").book({
      origin: ORIGIN, destination: DEST, parcel, currency_code: "php",
      service_code: "STD", order_id: "ord_1", seller_id: "sel_a", booking_key: "bk_1",
    })).rejects.toThrow(SellerMeasurementConflict)
  })

  it("will not combine two sellers' measurements into one parcel", async () => {
    await measure("sel_a", SHARED)
    await offer("sel_b", "var_other")
    await measure("sel_b", "var_other")
    const a = await parcelForSellerShipment(knex, {
      seller_id: "sel_a", items: [{ variant_id: SHARED }],
    })
    const b = await parcelForSellerShipment(knex, {
      seller_id: "sel_b", items: [{ variant_id: "var_other" }],
    })
    expect(() => combineParcels([a, b])).toThrow(SellerMeasurementConflict)
  })
})

describe("the gate cannot be bypassed · every door to a carrier is the same door", () => {
  const HAND_BUILT: Parcel = {
    // The 1200 g seed weight, copied off `product` into a parcel literal. It is
    // structurally identical to a measured parcel and nobody measured it.
    weight_grams: 1200, length_mm: 330, width_mm: 220, height_mm: 130,
    chargeable_weight_grams: 2697,
  }

  it("a hand-assembled parcel is REFUSED by rate()", async () => {
    registerCarrier(new MockPhCarrier())
    await expect(getCarrier("mock_ph").rate({
      origin: ORIGIN, destination: DEST, parcel: HAND_BUILT, currency_code: "php",
    })).rejects.toThrow(UnmeasuredParcel)
  })

  it("a hand-assembled parcel is REFUSED by book() — no waybill is bought", async () => {
    registerCarrier(new MockPhCarrier())
    await expect(getCarrier("mock_ph").book({
      origin: ORIGIN, destination: DEST, parcel: HAND_BUILT, currency_code: "php",
      service_code: "STD", order_id: "ord_1", seller_id: "sel_a", booking_key: "bk_1",
    })).rejects.toThrow(UnmeasuredParcel)
  })

  it("a SPREAD of a measured parcel loses the attestation and is refused", async () => {
    // The hazard being closed: a parcel that crossed a boundary which dropped
    // the proof is treated as unproven, not as presumed intact.
    await measure("sel_a", SHARED)
    const parcel = await parcelForSellerShipment(knex, {
      seller_id: "sel_a", items: [{ variant_id: SHARED }],
    })
    registerCarrier(new MockPhCarrier())
    await expect(getCarrier("mock_ph").rate({
      origin: ORIGIN, destination: DEST, parcel: { ...parcel }, currency_code: "php",
    })).rejects.toThrow(UnmeasuredParcel)
  })

  it("the attestation cannot be forged onto a parcel from outside the module", async () => {
    const forged = { ...HAND_BUILT } as Parcel & Record<string | symbol, unknown>
    for (const key of ["ubid.shipping.measured_parcel", "measured", "attested"]) {
      forged[Symbol.for(key)] = { seller_id: "sel_a", variant_ids: [SHARED] }
    }
    expect(attestationOf(forged)).toBeNull()
    registerCarrier(new MockPhCarrier())
    await expect(getCarrier("mock_ph").rate({
      origin: ORIGIN, destination: DEST, parcel: forged, currency_code: "php",
    })).rejects.toThrow(UnmeasuredParcel)
  })

  it("the attestation cannot be rewritten to claim a different seller", async () => {
    await measure("sel_a", SHARED)
    const parcel = await parcelForSellerShipment(knex, {
      seller_id: "sel_a", items: [{ variant_id: SHARED }],
    })
    const [stamp] = Object.getOwnPropertySymbols(parcel)
    expect(attestationOf(parcel)?.seller_id).toBe("sel_a")
    // Non-configurable and non-writable, so the owner claim is not editable.
    expect(() => Object.defineProperty(parcel, stamp, {
      value: { seller_id: "sel_b", variant_ids: [SHARED] },
    })).toThrow()
    expect(attestationOf(parcel)?.seller_id).toBe("sel_a")
  })

  it("the attested parcel never carries the stamp into a carrier payload", async () => {
    await measure("sel_a", SHARED)
    const parcel = await parcelForSellerShipment(knex, {
      seller_id: "sel_a", items: [{ variant_id: SHARED }],
    })
    expect(Object.keys(parcel).sort()).toEqual([
      "chargeable_weight_grams", "height_mm", "length_mm", "weight_grams", "width_mm",
    ])
    expect(JSON.parse(JSON.stringify(parcel))).toEqual({
      weight_grams: 900, length_mm: 330, width_mm: 220, height_mm: 130,
      chargeable_weight_grams: 2697,
    })
  })

  it("combineParcels cannot launder an unattested parcel into an attested one", async () => {
    await measure("sel_a", SHARED)
    const good = await parcelForSellerShipment(knex, {
      seller_id: "sel_a", items: [{ variant_id: SHARED }],
    })
    expect(() => combineParcels([good, HAND_BUILT])).toThrow(UnmeasuredParcel)
  })

  it("⛔ an attestation INHERITED through the prototype chain is not an attestation", async () => {
    // `Object.assign(Object.create(measured), { … })` is a brand-new object with
    // brand-new numbers wearing somebody else's proof. The claim is about these
    // four integers, so only an OWN property can make it.
    await measure("sel_a", SHARED)
    const good = await parcelForSellerShipment(knex, {
      seller_id: "sel_a", items: [{ variant_id: SHARED }],
    })
    const forged: Parcel = Object.assign(Object.create(good) as Parcel, {
      weight_grams: 1, length_mm: 1, width_mm: 1, height_mm: 1,
      chargeable_weight_grams: 1,
    })

    expect(attestationOf(forged)).toBeNull()
    registerCarrier(new MockPhCarrier())
    await expect(getCarrier("mock_ph").rate({
      origin: ORIGIN, destination: DEST, parcel: forged, currency_code: "php",
    })).rejects.toThrow(UnmeasuredParcel)
  })

  it("⛔ the library exports no way to stamp a parcel", async () => {
    // An exported stamping function makes the private symbol decorative: the
    // gate would then prove only that somebody called a function.
    expect(Object.keys(shippingLib)).not.toContain("attestParcel")
    expect(Object.keys(shippingLib)).toContain("assertMeasuredParcel")
  })

  it("⛔ quoteShipment does NOT answer an unmeasured parcel with a fallback PRICE", async () => {
    // A fallback is still a price, and it reaches the buyer labelled "estimated"
    // — which reads as "we checked", not "nobody ever weighed this".
    registerCarrier(new MockPhCarrier())
    await expect(quoteShipment(
      "mock_ph",
      { origin: ORIGIN, destination: DEST, parcel: HAND_BUILT, currency_code: "php" },
      { fallback: {
        service_code: "STD", service_name: "Standard",
        amount_minor: 9900, currency_code: "php",
      } }
    )).rejects.toThrow(UnmeasuredParcel)
  })

  it("but a measured parcel still gets its fallback when the carrier cannot rate", async () => {
    // The positive control. The fallback exists for carrier outages, and the
    // refusal above must not have taken it away.
    await measure("sel_a", SHARED)
    const good = await parcelForSellerShipment(knex, {
      seller_id: "sel_a", items: [{ variant_id: SHARED }],
    })
    registerCarrier(new MockPhCarrier({ fail_rating: true }))
    const quotes = await quoteShipment(
      "mock_ph",
      { origin: ORIGIN, destination: DEST, parcel: good, currency_code: "php" },
      { fallback: {
        service_code: "STD", service_name: "Standard",
        amount_minor: 9900, currency_code: "php",
      } }
    )
    expect(quotes).toHaveLength(1)
    expect(quotes[0].is_fallback).toBe(true)
    expect(quotes[0].amount_minor).toBe(9900)
  })
})

describe("manual and flat options keep working · 62 orders used that path", () => {
  it("a manual option is NOT carrier-rated and reads no measurements at all", async () => {
    expect(isCarrierRatedOption(MANUAL_OPTION)).toBe(false)
    expect(isCarrierRatedOption(CARRIER_OPTION)).toBe(true)
    expect(isCarrierRatedOption({ provider_id: null })).toBe(false)

    // No row exists for sel_a and this still resolves rather than raising.
    const res = await assertOptionSellable(knex, {
      option: MANUAL_OPTION, seller_id: "sel_a", items: [{ variant_id: SHARED }],
    })
    expect(res.carrier_rated).toBe(false)
    expect(res.parcel).toBeNull()
  })

  it("the manual path does not touch the database — it cannot fail on a missing row", async () => {
    let queried = false
    const spy = {
      raw: async <R = Record<string, unknown>>() => {
        queried = true
        return { rows: [] as R[] }
      },
    }
    await assertOptionSellable(spy, {
      option: MANUAL_OPTION, seller_id: "sel_a", items: [{ variant_id: SHARED }],
    })
    expect(queried).toBe(false)
  })

  it("quoting a manual option returns no carrier quote and raises nothing", async () => {
    const res = await quoteForSellerShipment(knex, {
      seller_id: "sel_a", carrier_id: "mock_ph", option: MANUAL_OPTION,
      origin: ORIGIN, destination: DEST, items: [{ variant_id: SHARED }],
      currency_code: "php",
    })
    expect(res.carrier_rated).toBe(false)
    expect(res.quotes).toBeNull()
  })
})

describe("the seller's worklist · the gate has to be actionable, not just a wall", () => {
  it("counts an offered variant with NO measurements row as blocked", async () => {
    // The gap this closes: `shippabilitySummary` counts rows, and a seller who
    // has measured nothing has no rows, so it reports an empty backlog.
    expect(await shippabilitySummary(knex, "sel_a"))
      .toEqual({ SHIPPABLE: 0, INCOMPLETE: 0, NOT_SHIPPABLE: 0, DIGITAL: 0 })

    const w = await shippabilityWorklist(knex, "sel_a")
    expect(w.total_offered).toBe(1)
    expect(w.blocked).toBe(1)
    expect(w.without_measurements_row).toBe(1)
    expect(w.entries[0].variant_id).toBe(SHARED)
    expect(w.entries[0].has_measurements_row).toBe(false)
    expect(w.entries[0].shippable_state).toBe("INCOMPLETE")
    expect(w.entries[0].missing)
      .toEqual(["weight_grams", "length_mm", "width_mm", "height_mm"])
  })

  it("names exactly which fields each variant is missing", async () => {
    await upsertVariantShipping(knex, {
      seller_id: "sel_a", variant_id: SHARED, weight_grams: 900, length_mm: 330,
      source: "SELLER",
    })
    const w = await shippabilityWorklist(knex, "sel_a")
    expect(w.entries[0].missing).toEqual(["width_mm", "height_mm"])
    expect(w.entries[0].has_measurements_row).toBe(true)
    expect(w.entries[0].reason).toContain("width_mm")
  })

  it("drops a variant from the worklist once it is genuinely measured", async () => {
    await measure("sel_a", SHARED)
    const w = await shippabilityWorklist(knex, "sel_a")
    expect(w.total_offered).toBe(1)
    expect(w.blocked).toBe(0)
    expect(w.entries).toEqual([])
  })

  it("flags measurements with no stated source — numbers nobody will vouch for", async () => {
    await client.query(
      `INSERT INTO ubid_variant_shipping
         (seller_id, variant_id, weight_grams, length_mm, width_mm, height_mm,
          shippable_state, source)
       VALUES ('sel_a', $1, 1200, 330, 220, 130, 'INCOMPLETE', 'UNSET')`,
      [SHARED]
    )
    const w = await shippabilityWorklist(knex, "sel_a")
    expect(w.blocked).toBe(1)
    expect(w.entries[0].missing).toEqual([])
    expect(w.entries[0].reason).toContain("UNSET")
  })

  it("🔒 is scoped to the caller — it does not leak or inherit another seller's work", async () => {
    await measure("sel_b", SHARED)
    // B measured it; A's worklist still shows A's own gap, and B's is clear.
    expect((await shippabilityWorklist(knex, "sel_a")).blocked).toBe(1)
    expect((await shippabilityWorklist(knex, "sel_b")).blocked).toBe(0)
    // ...and A's worklist never mentions a variant A does not offer.
    await offer("sel_b", "var_b_only")
    const a = await shippabilityWorklist(knex, "sel_a")
    expect(a.entries.map((e) => e.variant_id)).toEqual([SHARED])
  })

  it("truncates the listing without shrinking the reported backlog", async () => {
    for (const v of ["var_1", "var_2", "var_3"]) await offer("sel_a", v)
    const w = await shippabilityWorklist(knex, "sel_a", { limit: 2 })
    expect(w.entries).toHaveLength(2)
    // The count still describes the whole catalogue, not the page.
    expect(w.blocked).toBe(4)
  })

  it("refuses to build a worklist with no seller", async () => {
    await expect(shippabilityWorklist(knex, "")).rejects.toThrow()
  })
})
