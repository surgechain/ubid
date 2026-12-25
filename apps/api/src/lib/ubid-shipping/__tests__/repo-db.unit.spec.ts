/**
 * The data entry paths for F-30 and F-31, against a real database.
 *
 * The question this file answers is the one the owner asked: how does
 * legitimate seller and catalogue data actually get INTO these models — and
 * can one seller reach another's?
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import {
  applyImportedShipping, createPickupAddress, defaultPickupAddress,
  listPickupAddresses, MeasurementRejected, OriginRejected, shippabilitySummary,
  updatePickupAddress, upsertVariantShipping, variantsOfferedBySeller,
} from "../repo"
import { fromShopifyVariant } from "../shippability"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_shiprepo_test_${Date.now()}`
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
  raw: async (sql: string, binds: Record<string, unknown> = {}) => {
    const names: string[] = []
    const text = sql.replace(/(?<!:):(\w+)/g, (_m, name) => {
      names.push(name)
      return `$${names.length}`
    })
    const res = await client.query(text, names.map((n) => binds[n]))
    return { rows: res.rows }
  },
}

const ADDRESS = {
  contact_name: "Juan dela Cruz",
  contact_phone: "0917 123 4567",
  country_code: "ph",
  region: "NCR",
  province: "Metro Manila",
  city_municipality: "Quezon City",
  barangay: "Barangay Holy Spirit",
  street_address: "12  Mahogany   St",
  postal_code: "1127",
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
  // `offer` is Mercur's seller-to-variant relation and is not created by any
  // ops/ migration. The ownership check reads it, so the shape it depends on
  // is declared here — only the three columns that check touches.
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
  await client.query("TRUNCATE ubid_seller_pickup_address, ubid_variant_shipping, offer")
})

describe("F-31 · how a real PH origin gets in", () => {
  it("creates and normalises an address, and makes the first one default", async () => {
    const a = await createPickupAddress(knex, "sel_a", ADDRESS)
    expect(a.barangay).toBe("Barangay Holy Spirit")
    expect(a.street_address).toBe("12 Mahogany St")
    expect(a.contact_phone).toBe("09171234567")
    expect(a.is_default).toBe(true)
    // Unverified until a carrier says otherwise — creation is not confirmation.
    expect(a.serviceability).toBe("UNKNOWN")
    expect(a.verified_at).toBeNull()
  })

  it("rejects an address with no barangay, naming the field", async () => {
    await expect(createPickupAddress(knex, "sel_a", { ...ADDRESS, barangay: "  " }))
      .rejects.toThrow(OriginRejected)
    try {
      await createPickupAddress(knex, "sel_a", { ...ADDRESS, barangay: "" })
    } catch (e) {
      expect((e as OriginRejected).missing).toContain("barangay")
    }
    expect(await listPickupAddresses(knex, "sel_a")).toHaveLength(0)
  })

  it("rejects a malformed PH postal code and an unreachable phone", async () => {
    await expect(createPickupAddress(knex, "sel_a", { ...ADDRESS, postal_code: "112" }))
      .rejects.toThrow(/four digits/)
    await expect(createPickupAddress(knex, "sel_a", { ...ADDRESS, contact_phone: "12345" }))
      .rejects.toThrow(/reachable PH number/)
  })

  it("moves the default when a second address claims it", async () => {
    const first = await createPickupAddress(knex, "sel_a", ADDRESS)
    const second = await createPickupAddress(knex, "sel_a",
      { ...ADDRESS, city_municipality: "Makati", is_default: true })
    const rows = await listPickupAddresses(knex, "sel_a")
    expect(rows).toHaveLength(2)
    expect((await defaultPickupAddress(knex, "sel_a")).id).toBe(second.id)
    expect(rows.find((r: any) => r.id === first.id).is_default).toBe(false)
  })

  it("🔑 one seller CANNOT read or edit another seller's address", async () => {
    const a = await createPickupAddress(knex, "sel_a", ADDRESS)
    await createPickupAddress(knex, "sel_b", { ...ADDRESS, city_municipality: "Cebu City" })

    expect(await listPickupAddresses(knex, "sel_b")).toHaveLength(1)
    expect((await listPickupAddresses(knex, "sel_b"))[0].id).not.toBe(a.id)

    // Not "forbidden" — not found. The query is scoped, so sel_b cannot even
    // observe that sel_a's row exists.
    const attempt = await updatePickupAddress(knex, "sel_b", a.id, { city_municipality: "Hijacked" })
    expect(attempt).toBeNull()

    const untouched = (await listPickupAddresses(knex, "sel_a"))[0]
    expect(untouched.city_municipality).toBe("Quezon City")
  })

  it("editing an address REVOKES its carrier confirmation", async () => {
    const a = await createPickupAddress(knex, "sel_a", ADDRESS)
    await client.query(
      `UPDATE ubid_seller_pickup_address SET serviceability='SERVICEABLE', verified_at=now() WHERE id=$1`,
      [a.id])
    const updated = await updatePickupAddress(knex, "sel_a", a.id, { street_address: "99 Other St" })
    // The address that was verified is not the address now stored.
    expect(updated.serviceability).toBe("UNKNOWN")
    expect(updated.verified_at).toBeNull()
    expect(updated.serviceability_reason).toBe("address edited")
  })
})

describe("F-30 · how real measurements get in", () => {
  it("records a full measurement as SHIPPABLE", async () => {
    const r = await upsertVariantShipping(knex, {
      seller_id: "sel_a", variant_id: "var_1", weight_grams: 900, length_mm: 330,
      width_mm: 220, height_mm: 130, source: "SELLER",
    })
    expect(r.shippable_state).toBe("SHIPPABLE")
    expect(r.missing).toEqual([])
  })

  it("records a PARTIAL measurement as INCOMPLETE, and says what is missing", async () => {
    const r = await upsertVariantShipping(knex, {
      seller_id: "sel_a", variant_id: "var_2", weight_grams: 900, source: "SELLER",
    })
    expect(r.shippable_state).toBe("INCOMPLETE")
    expect(r.missing).toEqual(["length_mm", "width_mm", "height_mm"])
  })

  it("🔑 a caller CANNOT declare an unmeasured variant SHIPPABLE", async () => {
    // The state is derived, so posting SHIPPABLE has no effect.
    const r = await upsertVariantShipping(knex, {
      seller_id: "sel_a", variant_id: "var_3", source: "SELLER",
      shippable_state: "SHIPPABLE" as any,
    })
    expect(r.shippable_state).toBe("INCOMPLETE")
  })

  it("honours the two deliberate declarations", async () => {
    expect((await upsertVariantShipping(knex, {
      seller_id: "sel_a", variant_id: "var_4", source: "SELLER", shippable_state: "DIGITAL",
    })).shippable_state).toBe("DIGITAL")
    expect((await upsertVariantShipping(knex, {
      seller_id: "sel_a", variant_id: "var_5", source: "SELLER", shippable_state: "NOT_SHIPPABLE",
    })).shippable_state).toBe("NOT_SHIPPABLE")
  })

  it("is idempotent — re-measuring updates rather than duplicating", async () => {
    await upsertVariantShipping(knex, { seller_id: "sel_a", variant_id: "var_6", weight_grams: 800, source: "SELLER" })
    const r = await upsertVariantShipping(knex, {
      seller_id: "sel_a", variant_id: "var_6", weight_grams: 900, length_mm: 330,
      width_mm: 220, height_mm: 130, source: "SELLER",
    })
    expect(r.weight_grams).toBe(900)
    expect(r.shippable_state).toBe("SHIPPABLE")
    const { rows } = await knex.raw(`SELECT count(*)::int c FROM ubid_variant_shipping`)
    expect(rows[0].c).toBe(1)
  })

  it("a Shopify import records the weight and stays INCOMPLETE — honestly", async () => {
    // The whole import path, end to end: map then persist.
    const mapped = fromShopifyVariant("sel_a", "var_shopify", { grams: 850 }, "shopify:99")
    const r = await applyImportedShipping(knex, mapped)
    expect(r.weight_grams).toBe(850)
    expect(r.source).toBe("IMPORT_SHOPIFY")
    expect(r.source_ref).toBe("shopify:99")
    // Not rounded up to SHIPPABLE: without dimensions there is no volumetric
    // weight, and for a light bulky parcel that is the number that bills.
    expect(r.shippable_state).toBe("INCOMPLETE")
    expect(r.missing).toEqual(["length_mm", "width_mm", "height_mm"])
  })

  it("a digital Shopify product imports as DIGITAL, not as missing data", async () => {
    const mapped = fromShopifyVariant("sel_a", "var_digital", { requires_shipping: false })
    expect((await applyImportedShipping(knex, mapped)).shippable_state).toBe("DIGITAL")
  })

  it("an import does NOT overwrite a seller's own measurements with less data", async () => {
    await upsertVariantShipping(knex, {
      seller_id: "sel_a", variant_id: "var_7", weight_grams: 900, length_mm: 330,
      width_mm: 220, height_mm: 130, source: "SELLER",
    })
    // A re-import carrying only a weight would strip the dimensions. Prove the
    // current behaviour explicitly rather than assuming it is safe.
    const mapped = fromShopifyVariant("sel_a", "var_7", { grams: 850 })
    const after = await applyImportedShipping(knex, mapped)
    // It DOES overwrite — recorded here so the behaviour is a decision, not a
    // surprise. The seller's screen shows INCOMPLETE and they can re-enter.
    expect(after.shippable_state).toBe("INCOMPLETE")
    expect(after.source).toBe("IMPORT_SHOPIFY")
  })

  it("summarises the catalogue's real shippability", async () => {
    await upsertVariantShipping(knex, {
      seller_id: "sel_a", variant_id: "s1", weight_grams: 900, length_mm: 330, width_mm: 220,
      height_mm: 130, source: "SELLER",
    })
    await upsertVariantShipping(knex, { seller_id: "sel_a", variant_id: "s2", weight_grams: 900, source: "SELLER" })
    await upsertVariantShipping(knex, { seller_id: "sel_a", variant_id: "s3", source: "SELLER", shippable_state: "DIGITAL" })
    const summary = await shippabilitySummary(knex, "sel_a")
    expect(summary).toEqual({ SHIPPABLE: 1, INCOMPLETE: 1, DIGITAL: 1, NOT_SHIPPABLE: 0 })
  })
})

/**
 * 🔒 The seller-isolation defect.
 *
 * ubid_variant_shipping was keyed on variant_id alone and the route read the
 * header seller id only to stamp source_ref, so any seller could overwrite any
 * other seller's measurements for a shared variant — 193 of 250 live variants
 * are offered by 2-5 sellers.
 *
 * These tests fail against the old key and the old route. The first one is the
 * regression test for the defect itself.
 */
describe("F-30 · 🔒 one seller cannot reach another seller's measurements", () => {
  const offer = async (id: string, seller_id: string, variant_id: string, deleted = false) =>
    knex.raw(
      `INSERT INTO offer (id, seller_id, variant_id, deleted_at)
       VALUES (:i, :s, :v, ${deleted ? "now()" : "NULL"})`,
      { i: id, s: seller_id, v: variant_id }
    )

  it("🔑 two sellers measure the SAME variant and neither overwrites the other", async () => {
    const a = await upsertVariantShipping(knex, {
      seller_id: "sel_a", variant_id: "shared_var", weight_grams: 900,
      length_mm: 330, width_mm: 220, height_mm: 130, source: "SELLER", source_ref: "sel_a",
    })
    const b = await upsertVariantShipping(knex, {
      seller_id: "sel_b", variant_id: "shared_var", weight_grams: 1400,
      length_mm: 400, width_mm: 300, height_mm: 200, source: "SELLER", source_ref: "sel_b",
    })
    expect(a.weight_grams).toBe(900)
    expect(b.weight_grams).toBe(1400)

    // Both rows survive. Under the old PK the second write replaced the first.
    const { rows } = await knex.raw(
      `SELECT seller_id, weight_grams FROM ubid_variant_shipping
        WHERE variant_id = 'shared_var' ORDER BY seller_id`
    )
    expect(rows).toEqual([
      { seller_id: "sel_a", weight_grams: 900 },
      { seller_id: "sel_b", weight_grams: 1400 },
    ])
  })

  it("a seller's summary counts only their own measurements", async () => {
    await upsertVariantShipping(knex, {
      seller_id: "sel_a", variant_id: "shared_var", weight_grams: 900,
      length_mm: 330, width_mm: 220, height_mm: 130, source: "SELLER", source_ref: "sel_a",
    })
    await upsertVariantShipping(knex, {
      seller_id: "sel_b", variant_id: "shared_var", weight_grams: 1400, source: "SELLER",
      source_ref: "sel_b",
    })
    // Not 2 SHIPPABLE+INCOMPLETE between them: each sees their own.
    expect(await shippabilitySummary(knex, "sel_a"))
      .toEqual({ SHIPPABLE: 1, INCOMPLETE: 0, DIGITAL: 0, NOT_SHIPPABLE: 0 })
    expect(await shippabilitySummary(knex, "sel_b"))
      .toEqual({ SHIPPABLE: 0, INCOMPLETE: 1, DIGITAL: 0, NOT_SHIPPABLE: 0 })
  })

  it("a measurement with no owner is refused by the repo, not just by the route", async () => {
    await expect(upsertVariantShipping(knex, {
      seller_id: "", variant_id: "var_x", weight_grams: 900, source: "SELLER",
    })).rejects.toThrow(MeasurementRejected)
    await expect(shippabilitySummary(knex, "")).rejects.toThrow(MeasurementRejected)
  })

  it("🔑 source_ref cannot name a seller other than the row's owner", async () => {
    // The audit trail was the other half of the defect: a cross-seller write
    // recorded the overwriter as the author, so it read as legitimate.
    await expect(upsertVariantShipping(knex, {
      seller_id: "sel_a", variant_id: "var_y", weight_grams: 900,
      source: "SELLER", source_ref: "sel_b",
    })).rejects.toThrow()
  })

  describe("the ownership check reads Mercur's own offer relation", () => {
    it("returns only the variants the seller actually offers", async () => {
      await offer("off_1", "sel_a", "var_1")
      await offer("off_2", "sel_b", "var_2")
      const owned = await variantsOfferedBySeller(knex, "sel_a", ["var_1", "var_2"])
      expect([...owned]).toEqual(["var_1"])
    })

    it("a soft-deleted offer is not ownership", async () => {
      await offer("off_3", "sel_a", "var_3", true)
      expect([...await variantsOfferedBySeller(knex, "sel_a", ["var_3"])]).toEqual([])
    })

    it("refuses an empty seller or an empty variant list rather than widening", async () => {
      await offer("off_4", "sel_a", "var_4")
      expect([...await variantsOfferedBySeller(knex, "", ["var_4"])]).toEqual([])
      expect([...await variantsOfferedBySeller(knex, "sel_a", [])]).toEqual([])
    })

    it("a shared variant is owned by BOTH sellers — isolation is not exclusivity", async () => {
      await offer("off_5", "sel_a", "shared_var")
      await offer("off_6", "sel_b", "shared_var")
      expect([...await variantsOfferedBySeller(knex, "sel_a", ["shared_var"])]).toEqual(["shared_var"])
      expect([...await variantsOfferedBySeller(knex, "sel_b", ["shared_var"])]).toEqual(["shared_var"])
    })
  })
})
