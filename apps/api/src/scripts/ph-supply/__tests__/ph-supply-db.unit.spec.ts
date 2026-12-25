/**
 * F-32 · PH fixture supply against a real database.
 *
 * The questions this file answers are the ones the card raises. Does the
 * generated supply actually carry peso prices, and are those prices provably
 * not a constant multiple of any live USD or EUR amount — the 56.0000x
 * signature F-38 found on 1,112 rows? Is every variant a PH seller offers
 * measured, per seller, in integer grams and millimetres, when 0 of 250 live
 * variants have any measurement at all? Is every pickup address four-level and
 * Philippine, with a province that came from the ISO list rather than from
 * someone's memory? And can any of it be mistaken for the European demo data?
 *
 * The POSITIVE CONTROL is the live database's own defect, reconstructed here:
 * an EUR demo population with peso prices cloned at exactly 56x. If the ratio
 * detector cannot see that, it cannot see anything, and every "no constant
 * ratio" result in this file would be worthless.
 *
 * Every invariant is then shown to BITE: the plan or the database is damaged
 * one way at a time and the specific rule is required to fire.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { buildPlan, type ProvisioningPlan } from "../plan"
import {
  auditDatabase,
  checkPlan,
  MIN_DEPARTMENTS,
  type SqlRunner,
  type Violation,
} from "../invariants"
import {
  constantFxRatio,
  PriceBasisRejected,
  sellerSetPhp,
  type AuthoredPhpPrice,
} from "../pricing"
import {
  locateCountryStates,
  NCR_ISO_CODE,
  NCR_PROVINCE_NAME,
  parsePhProvinces,
  PH_ISO_PROVINCE_COUNT,
  PH_PROVINCES,
  resolveLocality,
} from "../provinces"
import { PH_FIXTURE_MARKER } from "../marker"
import {
  recordFixtureObjects,
  registrationsForPlan,
  writeMeasurements,
  writePickupAddress,
} from "../sql"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const SHIPPING = path.join(MIGRATIONS, "2026-09-04-ubid-shipping.sql")
const SELLER_SCOPE = path.join(
  MIGRATIONS,
  "2026-12-25-ubid-variant-shipping-seller-scope.sql"
)
const FIXTURE_MARKER_MIGRATION = path.join(
  MIGRATIONS,
  "2026-12-25-ubid-ph-fixture-marker.sql"
)

jest.setTimeout(300000)

const DB = `ubid_phsupply_test_${Date.now()}`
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
  raw: async (sql: string, binds: Record<string, unknown> = {}) => {
    const names: string[] = []
    const text = sql.replace(/(?<!:):(\w+)/g, (_m, name) => {
      names.push(name)
      return `$${names.length}`
    })
    const res = await client.query(
      text,
      names.map((n) => binds[n])
    )
    return { rows: res.rows as Record<string, unknown>[] }
  },
}

/**
 * The upstream tables this lane reads, in the shape the live database has
 * them. Medusa owns these; no ops/ migration creates them, so only the columns
 * the invariants and the repo layer actually touch are declared.
 */
const UPSTREAM_SCHEMA = `
  CREATE TABLE seller (
    id text PRIMARY KEY, name text NOT NULL, email text NOT NULL,
    handle text, currency_code text NOT NULL,
    status text NOT NULL DEFAULT 'active', status_reason text,
    description text, external_id text, metadata jsonb,
    created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz
  );
  CREATE TABLE product (
    id text PRIMARY KEY, handle text, title text, status text,
    metadata jsonb, deleted_at timestamptz
  );
  CREATE TABLE product_variant (
    id text PRIMARY KEY, product_id text, title text, sku text,
    metadata jsonb, deleted_at timestamptz
  );
  CREATE TABLE product_category (
    id text PRIMARY KEY, handle text, name text, deleted_at timestamptz
  );
  CREATE TABLE product_category_product (
    product_category_id text, product_id text
  );
  CREATE TABLE offer (
    id text PRIMARY KEY, seller_id text NOT NULL, variant_id text NOT NULL,
    product_id text, sku text NOT NULL, metadata jsonb,
    deleted_at timestamptz
  );
  CREATE TABLE price_set (id text PRIMARY KEY, deleted_at timestamptz);
  CREATE TABLE product_variant_price_set (
    variant_id text, price_set_id text, deleted_at timestamptz
  );
  CREATE TABLE price (
    id text PRIMARY KEY, price_set_id text, currency_code text NOT NULL,
    amount numeric NOT NULL, price_list_id text,
    created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz
  );
  CREATE TABLE price_rule (
    id text PRIMARY KEY, price_id text NOT NULL, attribute text NOT NULL,
    operator text NOT NULL DEFAULT 'eq', value text NOT NULL,
    priority integer NOT NULL DEFAULT 0, deleted_at timestamptz
  );
`

const applyMigrations = async () => {
  await client.query(fs.readFileSync(SHIPPING, "utf8"))
  await client.query(fs.readFileSync(SELLER_SCOPE, "utf8"))
  await client.query(fs.readFileSync(FIXTURE_MARKER_MIGRATION, "utf8"))
}

let seq = 0
const nextId = (prefix: string) => `${prefix}_${++seq}`

interface WrittenIds {
  sellerIdBySlug: Map<string, string>
  memberIdBySlug: Map<string, string>
  productIdByHandle: Map<string, string>
  variantIdBySku: Map<string, string>
  offerIdBySku: Map<string, string>
  stockLocationIdBySlug: Map<string, string>
  pickupAddressIdBySlug: Map<string, string>
}

/**
 * Writes the plan the way the provisioner does: pickup addresses and
 * measurements go through the shipping lane's own repository functions, and the
 * rows Medusa's workflows would create are inserted in the shape those
 * workflows produce — peso prices hanging off the master variant's price set,
 * scoped by an `offer_id` price rule, which is where Mercur actually keeps an
 * offer's price ladder.
 */
const applyPlan = async (plan: ProvisioningPlan): Promise<WrittenIds> => {
  const ids: WrittenIds = {
    sellerIdBySlug: new Map(),
    memberIdBySlug: new Map(),
    productIdByHandle: new Map(),
    variantIdBySku: new Map(),
    offerIdBySku: new Map(),
    stockLocationIdBySlug: new Map(),
    pickupAddressIdBySlug: new Map(),
  }

  for (const seller of plan.sellers) {
    const id = nextId("sel")
    ids.sellerIdBySlug.set(seller.slug, id)
    ids.memberIdBySlug.set(seller.slug, nextId("mem"))
    ids.stockLocationIdBySlug.set(seller.slug, nextId("sloc"))
    await knex.raw(
      `INSERT INTO seller (id, name, email, currency_code, description, external_id, metadata)
       VALUES (:id, :name, :email, :cur, :desc, :ext, :meta::jsonb)`,
      {
        id,
        name: seller.name,
        email: seller.email,
        cur: seller.currency_code,
        desc: seller.description,
        ext: seller.external_id,
        meta: JSON.stringify(seller.metadata),
      }
    )
    ids.pickupAddressIdBySlug.set(
      seller.slug,
      await writePickupAddress(knex, id, seller)
    )
  }

  for (const product of plan.products) {
    const productId = nextId("prod")
    ids.productIdByHandle.set(product.handle, productId)
    await knex.raw(
      `INSERT INTO product (id, handle, title, status, metadata)
       VALUES (:id, :handle, :title, 'published', :meta::jsonb)`,
      {
        id: productId,
        handle: product.handle,
        title: product.title,
        meta: JSON.stringify(product.metadata),
      }
    )
    for (const variant of product.variants) {
      const variantId = nextId("var")
      ids.variantIdBySku.set(variant.sku, variantId)
      const priceSetId = nextId("pset")
      await knex.raw(
        `INSERT INTO product_variant (id, product_id, title, sku) VALUES (:id, :p, :t, :sku)`,
        { id: variantId, p: productId, t: variant.title, sku: variant.sku }
      )
      await knex.raw(`INSERT INTO price_set (id) VALUES (:id)`, { id: priceSetId })
      await knex.raw(
        `INSERT INTO product_variant_price_set (variant_id, price_set_id) VALUES (:v, :ps)`,
        { v: variantId, ps: priceSetId }
      )
    }
  }

  for (const offer of plan.offers) {
    const offerId = nextId("offer")
    ids.offerIdBySku.set(offer.sku, offerId)
    const variantId = ids.variantIdBySku.get(offer.variant_sku)!
    const { rows } = await knex.raw(
      `SELECT price_set_id FROM product_variant_price_set WHERE variant_id = :v`,
      { v: variantId }
    )
    const priceSetId = String(rows[0].price_set_id)
    await knex.raw(
      `INSERT INTO offer (id, seller_id, variant_id, product_id, sku, metadata)
       VALUES (:id, :s, :v, :p, :sku, :meta::jsonb)`,
      {
        id: offerId,
        s: ids.sellerIdBySlug.get(offer.seller_slug)!,
        v: variantId,
        p: ids.productIdByHandle.get(offer.product_handle)!,
        sku: offer.sku,
        meta: JSON.stringify({ ubid_fixture: PH_FIXTURE_MARKER }),
      }
    )
    for (const price of offer.prices) {
      const priceId = nextId("price")
      await knex.raw(
        `INSERT INTO price (id, price_set_id, currency_code, amount)
         VALUES (:id, :ps, :cur, :amt)`,
        { id: priceId, ps: priceSetId, cur: price.currency_code, amt: price.amount }
      )
      await knex.raw(
        `INSERT INTO price_rule (id, price_id, attribute, value)
         VALUES (:id, :p, 'offer_id', :v)`,
        { id: nextId("prule"), p: priceId, v: offerId }
      )
    }
  }

  await writeMeasurements(
    knex,
    plan.measurements,
    ids.sellerIdBySlug,
    ids.variantIdBySku
  )

  await recordFixtureObjects(
    knex,
    plan.marker,
    plan.batch_ref,
    registrationsForPlan(plan, ids)
  )

  return ids
}

/**
 * THE POSITIVE CONTROL — the live defect, rebuilt.
 *
 * Five European demo sellers priced in EUR, each EUR price cloned to PHP at
 * exactly 56.0000x, which is what `ops/migrations/2026-09-02-php-offer-price-rules.sql`
 * did to 1,112 rows. Returns the EUR amounts and the cloned peso amounts.
 */
const CLONE_RATE = 56
const EU_DEMO_EUR = [72, 125, 155, 226, 232]

const seedEuDemoWithClonedPesos = async () => {
  const eur: number[] = []
  const clonedPhp: number[] = []
  const sellerId = nextId("sel")
  await knex.raw(
    `INSERT INTO seller (id, name, email, currency_code, description)
     VALUES (:id, 'Sole Society', 'seller@mercur.dev', 'eur', 'European demo footwear seller.')`,
    { id: sellerId }
  )
  for (const amount of EU_DEMO_EUR) {
    const variantId = nextId("var")
    const priceSetId = nextId("pset")
    const offerId = nextId("offer")
    await knex.raw(
      `INSERT INTO product_variant (id, title, sku) VALUES (:id, 'EU 42', :sku)`,
      { id: variantId, sku: `EUDEMO-${variantId}` }
    )
    await knex.raw(`INSERT INTO price_set (id) VALUES (:id)`, { id: priceSetId })
    await knex.raw(
      `INSERT INTO product_variant_price_set (variant_id, price_set_id) VALUES (:v, :ps)`,
      { v: variantId, ps: priceSetId }
    )
    await knex.raw(
      `INSERT INTO offer (id, seller_id, variant_id, sku) VALUES (:id, :s, :v, :sku)`,
      { id: offerId, s: sellerId, v: variantId, sku: `OFFER-EUDEMO-${offerId}` }
    )
    for (const [currency, value] of [
      ["eur", amount],
      ["php", amount * CLONE_RATE],
    ] as Array<[string, number]>) {
      const priceId = nextId("price")
      await knex.raw(
        `INSERT INTO price (id, price_set_id, currency_code, amount)
         VALUES (:id, :ps, :cur, :amt)`,
        { id: priceId, ps: priceSetId, cur: currency, amt: value }
      )
      await knex.raw(
        `INSERT INTO price_rule (id, price_id, attribute, value)
         VALUES (:id, :p, 'offer_id', :v)`,
        { id: nextId("prule"), p: priceId, v: offerId }
      )
    }
    eur.push(amount)
    clonedPhp.push(amount * CLONE_RATE)
  }
  return { eur, clonedPhp, sellerId }
}

const rules = (violations: readonly Violation[]) => violations.map((v) => v.rule)

const freshPlan = (): ProvisioningPlan =>
  JSON.parse(JSON.stringify(buildPlan("2026-12-25"))) as ProvisioningPlan

beforeAll(async () => {
  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`CREATE DATABASE "${DB}"`)
  await admin.end()
  client = conn(DB)
  await client.connect()
}, 120000)

afterAll(async () => {
  if (client) {
    await client.end()
  }
  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`DROP DATABASE IF EXISTS "${DB}"`)
  await admin.end()
}, 120000)

beforeEach(async () => {
  await client.query(`
    DROP TABLE IF EXISTS
      ubid_fixture_object, ubid_seed_seller_suspension,
      ubid_variant_shipping, ubid_seller_pickup_address,
      ubid_shipment_event, ubid_shipment, ubid_carrier_account,
      price_rule, price, product_variant_price_set, price_set, offer,
      product_category_product, product_category, product_variant, product,
      seller CASCADE;
  `)
  await client.query(UPSTREAM_SCHEMA)
  await applyMigrations()
  seq = 0
})

describe("the reused ISO 3166-2:PH data", () => {
  it("is the repository's single copy, all 77 entries, NCR included", () => {
    expect(Object.keys(PH_PROVINCES)).toHaveLength(PH_ISO_PROVINCE_COUNT)
    expect(PH_PROVINCES[NCR_ISO_CODE]).toBe("Metro Manila")
    expect(NCR_PROVINCE_NAME).toBe("Metro Manila")
  })

  it("parses exactly what the vendor module itself exports, so the two cannot drift", async () => {
    // The specifier is assembled rather than written as a literal because
    // `packages/vendor` is ESM and this app is CommonJS: a literal relative
    // import across that boundary is TS2835/TS1479. The runtime boundary is
    // exactly the reason `provinces.ts` reads the file instead of importing it,
    // and this assertion is what keeps the parse honest.
    const specifier = [
      "..", "..", "..", "..", "..", "..",
      "packages", "vendor", "src", "lib", "data", "country-states",
    ].join("/")
    const countryStates = (await import(specifier)) as {
      getCountryProvinceObjectByIso2: (
        iso2: string
      ) => { type: string; options: Record<string, string> } | null
    }
    const exported = countryStates.getCountryProvinceObjectByIso2("PH")
    expect(exported).not.toBeNull()
    expect(exported!.type).toBe("region")
    expect(exported!.options).toEqual({ ...PH_PROVINCES })
  })

  it("reads the copy that is actually on disk", () => {
    expect(locateCountryStates()).toMatch(
      /packages\/vendor\/src\/lib\/data\/country-states\.ts$/
    )
  })

  it("throws rather than return a shorter list when the upstream shape changes", () => {
    const source = fs.readFileSync(locateCountryStates(), "utf8")
    expect(() => parsePhProvinces(source.replace(/\n  PH: \{/, "\n  PHX: {"))).toThrow(
      /could not be found/
    )
    expect(() =>
      parsePhProvinces(source.replace('"PH-ABR": "Abra",\n', ""))
    ).toThrow(/expected 77 ISO 3166-2:PH subdivision entries, parsed 76/)
  })

  it("resolves a province from its code, so no province name is ever typed by hand", () => {
    expect(
      resolveLocality({
        iso_province_code: "PH-CEB",
        region: "Central Visayas",
        city_municipality: "Mandaue",
        barangay: "Tipolo",
        postal_code: "6014",
      })
    ).toMatchObject({ province: "Cebu", country_code: "ph", ncr: false })
  })

  it("refuses a subdivision code that is not Philippine", () => {
    expect(() =>
      resolveLocality({
        iso_province_code: "PH-XXX",
        region: "Nowhere",
        city_municipality: "Nowhere",
        barangay: "Nowhere",
        postal_code: "1000",
      })
    ).toThrow(/not an ISO 3166-2:PH subdivision code/)
  })

  it("will not let an NCR address borrow a province, or a province borrow NCR", () => {
    expect(() =>
      resolveLocality({
        iso_province_code: NCR_ISO_CODE,
        region: "Central Luzon",
        city_municipality: "Quezon City",
        barangay: "Bagumbayan",
        postal_code: "1110",
      })
    ).toThrow(/National Capital Region/)

    expect(() =>
      resolveLocality({
        iso_province_code: "PH-CAV",
        region: "National Capital Region",
        city_municipality: "Dasmarinas",
        barangay: "Burol",
        postal_code: "4114",
      })
    ).toThrow(/requires ISO code PH-00/)
  })
})

describe("POSITIVE CONTROL — the 56x clone the detector must see", () => {
  it("names the ratio when every peso amount is a constant multiple", () => {
    const finding = constantFxRatio(
      EU_DEMO_EUR.map((e) => e * CLONE_RATE),
      EU_DEMO_EUR
    )
    expect(finding).not.toBeNull()
    expect(finding!.ratio).toBe(CLONE_RATE)
    expect(finding!.matched).toBe(finding!.total)
  })

  it("sees it through the database audit too", async () => {
    const { clonedPhp, eur } = await seedEuDemoWithClonedPesos()
    const { rows: php } = await knex.raw(
      `SELECT amount FROM price WHERE currency_code = 'php'`
    )
    const { rows: foreign } = await knex.raw(
      `SELECT DISTINCT amount FROM price WHERE currency_code = 'eur'`
    )
    expect(php.map((r) => Number(r.amount)).sort()).toEqual(
      [...clonedPhp].sort()
    )
    const finding = constantFxRatio(
      php.map((r) => Number(r.amount)),
      foreign.map((r) => Number(r.amount))
    )
    expect(finding).not.toBeNull()
    expect(finding!.ratio).toBe(CLONE_RATE)
    expect(eur).toHaveLength(EU_DEMO_EUR.length)
  })

  it("reports nothing when there is no constant, which is the only way a clean result means anything", () => {
    expect(constantFxRatio([1095, 249, 1490], EU_DEMO_EUR)).toBeNull()
    expect(constantFxRatio([], EU_DEMO_EUR)).toBeNull()
    expect(constantFxRatio([1095], [])).toBeNull()
  })

  it("still names the clone when the same peso figure repeats", () => {
    const pesos = [...EU_DEMO_EUR, ...EU_DEMO_EUR].map((e) => e * CLONE_RATE)
    const finding = constantFxRatio(pesos, EU_DEMO_EUR)
    expect(finding).not.toBeNull()
    expect(finding!.ratio).toBe(CLONE_RATE)
  })

  it("does not cry clone against a dense foreign population it was never converted from", () => {
    // Harsher than the live database: every integer EUR amount from 50 to 300,
    // plus the 1.08x USD ladder the demo seeder produces from each of them.
    const dense: number[] = []
    for (let eur = 50; eur <= 300; eur++) {
      dense.push(eur, Math.round(eur * 1.08))
    }
    const pesos = buildPlan("2026-12-25").offers.flatMap((offer) =>
      offer.prices.map((price) => price.amount)
    )
    expect(pesos.length).toBeGreaterThan(50)
    expect(constantFxRatio(pesos, dense)).toBeNull()
  })
})

describe("the generated plan", () => {
  it("satisfies every invariant against the live EUR/USD amounts", async () => {
    await seedEuDemoWithClonedPesos()
    const { rows: foreign } = await knex.raw(
      `SELECT DISTINCT amount FROM price WHERE currency_code IN ('usd','eur')`
    )
    const plan = buildPlan("2026-12-25")
    expect(
      checkPlan(
        plan,
        foreign.map((r) => Number(r.amount))
      )
    ).toEqual([])
  })

  it("puts PHP supply in the empty departments, not in Fashion", () => {
    const plan = buildPlan("2026-12-25")
    const departments = new Set(plan.products.map((p) => p.department_handle))
    expect(departments.size).toBeGreaterThanOrEqual(MIN_DEPARTMENTS)
    expect(departments.has("fashion")).toBe(false)
    expect(plan.sellers.every((s) => s.currency_code === "php")).toBe(true)
  })

  it("prices every offer in pesos and in nothing else", () => {
    const plan = buildPlan("2026-12-25")
    const currencies = new Set(
      plan.offers.flatMap((o) => o.prices.map((p) => p.currency_code))
    )
    expect([...currencies]).toEqual(["php"])
    expect(
      plan.offers.every((o) =>
        o.prices.every(
          (p) => p.basis.kind === "SELLER_SET" && Number.isInteger(p.amount)
        )
      )
    ).toBe(true)
  })

  it("measures every variant each seller offers, per seller", () => {
    const plan = buildPlan("2026-12-25")
    const offered = new Set(
      plan.offers.map((o) => `${o.seller_slug}::${o.variant_sku}`)
    )
    const measured = new Set(
      plan.measurements.map((m) => `${m.seller_slug}::${m.variant_sku}`)
    )
    expect([...offered].sort()).toEqual([...measured].sort())
    expect(
      plan.measurements.every(
        (m) =>
          Number.isInteger(m.weight_grams) &&
          Number.isInteger(m.length_mm) &&
          Number.isInteger(m.width_mm) &&
          Number.isInteger(m.height_mm) &&
          m.weight_grams > 0 &&
          m.length_mm > 0 &&
          m.width_mm > 0 &&
          m.height_mm > 0
      )
    ).toBe(true)
  })

  it("gives two sellers different parcels for the same variant", () => {
    const plan = buildPlan("2026-12-25")
    const sku = plan.products[0].variants[0].sku
    const forSku = plan.measurements.filter((m) => m.variant_sku === sku)
    expect(forSku.length).toBeGreaterThan(1)
    expect(new Set(forSku.map((m) => m.weight_grams)).size).toBeGreaterThan(1)
  })
})

describe("the F-38 gate on authored peso prices", () => {
  it("accepts a seller-set whole-peso amount", () => {
    expect(sellerSetPhp(1095, "Mandaue Electronics Hub", "counter price")).toMatchObject({
      currency_code: "php",
      amount: 1095,
    })
  })

  it("refuses a fractional or non-positive amount", () => {
    expect(() => sellerSetPhp(10.5, "x", "y")).toThrow(PriceBasisRejected)
    expect(() => sellerSetPhp(0, "x", "y")).toThrow(PriceBasisRejected)
  })

  it("refuses an unattributed price", () => {
    expect(() => sellerSetPhp(100, "  ", "y")).toThrow(/name who set it/)
  })

  it("refuses a recorded-FX basis, because no rate with a source and a date exists", () => {
    const fx: AuthoredPhpPrice = {
      currency_code: "php",
      amount: 5600,
      basis: {
        kind: "RECORDED_FX",
        base_currency: "usd",
        rate: 56,
        rate_source: "nobody",
        rate_date: "2026-12-25",
      },
    }
    const plan = freshPlan()
    plan.offers[0].prices = [fx]
    expect(rules(checkPlan(plan, []))).toContain("price.seller_set_basis")
  })
})

describe("the invariants bite", () => {
  it("fires when a barangay is missing — the level PH couriers route on", () => {
    const plan = freshPlan()
    plan.sellers[0].pickup.barangay = "  "
    const fired = rules(checkPlan(plan, []))
    expect(fired).toContain("pickup.four_level_hierarchy")
    expect(fired).toContain("pickup.accepted_by_shipping_lane")
  })

  it("fires when a province was typed by hand instead of resolved from ISO", () => {
    const plan = freshPlan()
    plan.sellers[3].pickup.province = "Cebu Province"
    expect(rules(checkPlan(plan, []))).toContain(
      "pickup.province_is_iso_3166_2_ph"
    )
  })

  it("fires when a seller is not priced in pesos", () => {
    const plan = freshPlan()
    plan.sellers[0].currency_code = "eur"
    expect(rules(checkPlan(plan, []))).toContain("seller.currency_is_php")
  })

  it("fires when the pickup address is not Philippine", () => {
    const plan = freshPlan()
    plan.sellers[1].pickup.country_code = "de"
    expect(rules(checkPlan(plan, []))).toContain("pickup.country_is_ph")
  })

  it("fires on a four-digit postal code that is not four digits", () => {
    const plan = freshPlan()
    plan.sellers[2].pickup.postal_code = "20091"
    expect(rules(checkPlan(plan, []))).toContain(
      "pickup.postal_code_four_digits"
    )
  })

  it("fires on an unreachable pickup phone", () => {
    const plan = freshPlan()
    plan.sellers[4].pickup.contact_phone = "555-0100"
    expect(rules(checkPlan(plan, []))).toContain("pickup.phone_reachable")
  })

  it("fires when an offered variant is left unmeasured", () => {
    const plan = freshPlan()
    plan.measurements.shift()
    expect(rules(checkPlan(plan, []))).toContain(
      "measurement.every_offered_variant_measured"
    )
  })

  it("fires on a zero-gram parcel, which would rate at the carrier minimum", () => {
    const plan = freshPlan()
    plan.measurements[0].weight_grams = 0
    expect(rules(checkPlan(plan, []))).toContain("measurement.positive_integer")
  })

  it("fires when a measurement names a seller who does not offer the variant", () => {
    const plan = freshPlan()
    plan.measurements[0].seller_slug = "bonuan-wellness"
    const fired = rules(checkPlan(plan, []))
    expect(fired).toContain("measurement.owner_offers_the_variant")
    expect(fired).toContain("measurement.every_offered_variant_measured")
  })

  it("fires when a foreign price appears beside a peso price", () => {
    const plan = freshPlan()
    plan.offers[0].prices.push({
      currency_code: "usd",
      amount: 20,
      basis: { kind: "SELLER_SET", set_by: "x", reference: "y" },
    } as unknown as AuthoredPhpPrice)
    expect(rules(checkPlan(plan, []))).toContain("price.php_only")
  })

  it("fires when the peso prices become a constant multiple of the EUR demo prices", () => {
    const plan = freshPlan()
    plan.offers = plan.offers.slice(0, EU_DEMO_EUR.length).map((offer, i) => ({
      ...offer,
      prices: [
        {
          currency_code: "php",
          amount: EU_DEMO_EUR[i] * CLONE_RATE,
          basis: { kind: "SELLER_SET", set_by: "x", reference: "y" },
        } as AuthoredPhpPrice,
      ],
    }))
    const fired = checkPlan(plan, EU_DEMO_EUR)
    expect(rules(fired)).toContain("price.no_constant_fx_ratio")
    expect(
      fired.find((v) => v.rule === "price.no_constant_fx_ratio")!.detail
    ).toContain("56")
  })

  it("fires when the marker is stripped off a product or a seller", () => {
    const plan = freshPlan()
    plan.products[0].handle = "power-bank"
    plan.products[0].title = "Fast-Charge Power Bank"
    plan.sellers[0].external_id = "sel_real_store"
    const fired = rules(checkPlan(plan, []))
    expect(fired).toContain("product.marked")
    expect(fired).toContain("seller.marked")
  })

  it("fires when a product lands in a department that was not empty", () => {
    const plan = freshPlan()
    plan.products[0].department_handle = "fashion"
    expect(rules(checkPlan(plan, []))).toContain("product.department_was_empty")
  })
})

describe("the written database", () => {
  it("audits clean beside the European demo data and its cloned pesos", async () => {
    await seedEuDemoWithClonedPesos()
    const plan = buildPlan("2026-12-25")
    await applyPlan(plan)
    expect(await auditDatabase(knex, plan.marker)).toEqual([])
  })

  it("leaves the European demo rows exactly as they were", async () => {
    const { clonedPhp } = await seedEuDemoWithClonedPesos()
    const before = await client.query(
      `SELECT id, currency_code, amount FROM price ORDER BY id`
    )
    await applyPlan(buildPlan("2026-12-25"))
    const after = await client.query(
      `SELECT id, currency_code, amount FROM price WHERE id = ANY($1) ORDER BY id`,
      [before.rows.map((r) => r.id)]
    )
    expect(after.rows).toEqual(before.rows)
    expect(clonedPhp).toHaveLength(EU_DEMO_EUR.length)
  })

  it("stores every parcel as a positive integer and derives SHIPPABLE", async () => {
    const plan = buildPlan("2026-12-25")
    await applyPlan(plan)
    const { rows } = await client.query(
      `SELECT weight_grams, length_mm, width_mm, height_mm, shippable_state,
              source, source_ref
         FROM ubid_variant_shipping`
    )
    expect(rows).toHaveLength(plan.measurements.length)
    for (const row of rows) {
      expect(Number.isInteger(row.weight_grams)).toBe(true)
      expect(row.weight_grams).toBeGreaterThan(0)
      expect(row.length_mm).toBeGreaterThan(0)
      expect(row.width_mm).toBeGreaterThan(0)
      expect(row.height_mm).toBeGreaterThan(0)
      expect(row.shippable_state).toBe("SHIPPABLE")
      expect(row.source).toBe("ADMIN")
      expect(row.source_ref).toBe(PH_FIXTURE_MARKER)
    }
  })

  it("keys measurements per seller, so two sellers hold different parcels for one variant", async () => {
    const plan = buildPlan("2026-12-25")
    const ids = await applyPlan(plan)
    const sharedSku = plan.products[0].variants[0].sku
    const variantId = ids.variantIdBySku.get(sharedSku)!
    const { rows } = await client.query(
      `SELECT seller_id, weight_grams FROM ubid_variant_shipping
        WHERE variant_id = $1 ORDER BY seller_id`,
      [variantId]
    )
    expect(rows.length).toBeGreaterThan(1)
    expect(new Set(rows.map((r) => r.weight_grams)).size).toBeGreaterThan(1)
  })

  it("holds a four-level PH pickup address for every fixture seller", async () => {
    const plan = buildPlan("2026-12-25")
    await applyPlan(plan)
    const { rows } = await client.query(
      `SELECT region, province, city_municipality, barangay, country_code,
              postal_code, serviceability, verified_at
         FROM ubid_seller_pickup_address`
    )
    expect(rows).toHaveLength(plan.sellers.length)
    const provinces = new Set(Object.values(PH_PROVINCES))
    for (const row of rows) {
      expect(row.country_code).toBe("ph")
      expect(row.region.trim().length).toBeGreaterThan(0)
      expect(row.city_municipality.trim().length).toBeGreaterThan(0)
      expect(row.barangay.trim().length).toBeGreaterThan(0)
      expect(provinces.has(row.province)).toBe(true)
      expect(row.postal_code).toMatch(/^\d{4}$/)
      expect(row.serviceability).toBe("UNKNOWN")
      expect(row.verified_at).toBeNull()
    }
    const ncr = rows.filter((r) => r.province === NCR_PROVINCE_NAME)
    expect(ncr).toHaveLength(1)
    expect(ncr[0].region).toBe("National Capital Region")
  })

  it("records every created object in ubid_fixture_object under one marker", async () => {
    const plan = buildPlan("2026-12-25")
    await applyPlan(plan)
    const { rows } = await client.query(
      `SELECT object_kind, count(*)::int AS n, count(DISTINCT marker)::int AS markers
         FROM ubid_fixture_object GROUP BY object_kind ORDER BY object_kind`
    )
    const byKind = new Map(rows.map((r) => [r.object_kind, Number(r.n)]))
    expect(byKind.get("SELLER")).toBe(plan.sellers.length)
    expect(byKind.get("PRODUCT")).toBe(plan.products.length)
    expect(byKind.get("OFFER")).toBe(plan.offers.length)
    expect(byKind.get("VARIANT_SHIPPING")).toBe(plan.measurements.length)
    expect(byKind.get("PICKUP_ADDRESS")).toBe(plan.sellers.length)
    expect(rows.every((r) => Number(r.markers) === 1)).toBe(true)
  })

  it("carries peso prices and no foreign price on any fixture offer", async () => {
    await seedEuDemoWithClonedPesos()
    const plan = buildPlan("2026-12-25")
    await applyPlan(plan)
    const { rows } = await client.query(
      `SELECT p.currency_code, count(*)::int AS n
         FROM offer o
         JOIN price_rule pr ON pr.attribute = 'offer_id' AND pr.value = o.id
         JOIN price p ON p.id = pr.price_id
        WHERE o.sku LIKE 'PHFIXTURE-%'
        GROUP BY p.currency_code`
    )
    expect(rows).toEqual([{ currency_code: "php", n: plan.offers.length }])
  })
})

describe("the database audit bites", () => {
  it("fires when a measurement row is removed after the fact", async () => {
    const plan = buildPlan("2026-12-25")
    await applyPlan(plan)
    await client.query(
      `DELETE FROM ubid_variant_shipping
        WHERE ctid IN (SELECT ctid FROM ubid_variant_shipping LIMIT 1)`
    )
    expect(rules(await auditDatabase(knex, plan.marker))).toContain(
      "db.every_offered_variant_measured"
    )
  })

  it("fires when a measurement is left incomplete", async () => {
    const plan = buildPlan("2026-12-25")
    await applyPlan(plan)
    await client.query(
      `UPDATE ubid_variant_shipping SET shippable_state = 'INCOMPLETE', height_mm = NULL
        WHERE ctid IN (SELECT ctid FROM ubid_variant_shipping LIMIT 1)`
    )
    expect(rules(await auditDatabase(knex, plan.marker))).toContain(
      "db.every_offered_variant_measured"
    )
  })

  it("fires when a USD price is hung on a fixture offer", async () => {
    const plan = buildPlan("2026-12-25")
    const ids = await applyPlan(plan)
    const offerId = ids.offerIdBySku.get(plan.offers[0].sku)!
    await client.query(
      `INSERT INTO price (id, price_set_id, currency_code, amount)
       VALUES ('price_intruder', NULL, 'usd', 20)`
    )
    await client.query(
      `INSERT INTO price_rule (id, price_id, attribute, value)
       VALUES ('prule_intruder', 'price_intruder', 'offer_id', $1)`,
      [offerId]
    )
    expect(rules(await auditDatabase(knex, plan.marker))).toContain(
      "db.php_only_on_fixture_offers"
    )
  })

  it("fires when the peso prices in the database are a constant multiple of a live EUR amount", async () => {
    await seedEuDemoWithClonedPesos()
    const plan = buildPlan("2026-12-25")
    const ids = await applyPlan(plan)
    const keep = plan.offers.slice(0, EU_DEMO_EUR.length)
    await client.query(
      `DELETE FROM price_rule WHERE attribute = 'offer_id' AND value IN (
         SELECT id FROM offer WHERE sku LIKE 'PHFIXTURE-%' AND id <> ALL($1)
       )`,
      [keep.map((o) => ids.offerIdBySku.get(o.sku)!)]
    )
    for (const [i, offer] of keep.entries()) {
      await client.query(
        `UPDATE price SET amount = $1
           WHERE id IN (SELECT price_id FROM price_rule
                         WHERE attribute = 'offer_id' AND value = $2)`,
        [EU_DEMO_EUR[i] * CLONE_RATE, ids.offerIdBySku.get(offer.sku)!]
      )
    }
    const fired = await auditDatabase(knex, plan.marker)
    expect(rules(fired)).toContain("db.no_constant_fx_ratio")
    expect(
      fired.find((v) => v.rule === "db.no_constant_fx_ratio")!.detail
    ).toContain("56")
  })

  it("fires when a fixture seller's currency is changed away from php", async () => {
    const plan = buildPlan("2026-12-25")
    await applyPlan(plan)
    await client.query(
      `UPDATE seller SET currency_code = 'eur' WHERE external_id LIKE $1`,
      [`${PH_FIXTURE_MARKER}%`]
    )
    expect(rules(await auditDatabase(knex, plan.marker))).toContain(
      "db.seller_currency_is_php"
    )
  })

  it("fires when a registry row is deleted", async () => {
    const plan = buildPlan("2026-12-25")
    await applyPlan(plan)
    await client.query(`DELETE FROM ubid_fixture_object WHERE object_kind = 'SELLER'`)
    expect(rules(await auditDatabase(knex, plan.marker))).toContain(
      "db.fixture_registry_complete"
    )
  })

  it("fires when a measurement's attribution is rewritten", async () => {
    const plan = buildPlan("2026-12-25")
    await applyPlan(plan)
    await client.query(
      `UPDATE ubid_variant_shipping SET source_ref = 'someone-else'
        WHERE ctid IN (SELECT ctid FROM ubid_variant_shipping LIMIT 1)`
    )
    expect(rules(await auditDatabase(knex, plan.marker))).toContain(
      "db.measurement_marked"
    )
  })

  it("fires when there is no PH fixture supply at all", async () => {
    expect(rules(await auditDatabase(knex, PH_FIXTURE_MARKER))).toContain(
      "db.fixture_sellers_exist"
    )
  })
})

describe("the fixture-marker migration", () => {
  it("is safe to re-run", async () => {
    await applyMigrations()
    await applyMigrations()
    const { rows } = await client.query(
      `SELECT to_regclass('public.ubid_fixture_object') AS a,
              to_regclass('public.ubid_seed_seller_suspension') AS b`
    )
    expect(rows[0].a).not.toBeNull()
    expect(rows[0].b).not.toBeNull()
  })

  it("refuses a second marker, so there is only ever one population to grep for", async () => {
    await expect(
      client.query(
        `INSERT INTO ubid_fixture_object (marker, object_kind, object_id, batch_ref)
         VALUES ('SOME-OTHER-FIXTURE', 'SELLER', 'sel_x', 'b')`
      )
    ).rejects.toThrow(/ubid_fx_marker_ck/)
  })

  it("refuses an object kind it does not know", async () => {
    await expect(
      client.query(
        `INSERT INTO ubid_fixture_object (marker, object_kind, object_id, batch_ref)
         VALUES ($1, 'CUSTOMER', 'cus_x', 'b')`,
        [PH_FIXTURE_MARKER]
      )
    ).rejects.toThrow(/ubid_fx_kind_ck/)
  })

  it("refuses a suspension record whose restore would be a no-op", async () => {
    await expect(
      client.query(
        `INSERT INTO ubid_seed_seller_suspension
           (seller_id, previous_status, applied_status, reason, ruling_ref, suspended_by)
         VALUES ('sel_1', 'suspended', 'suspended', 'r', 'F-32', 'test')`
      )
    ).rejects.toThrow(/ubid_sss_status_differs_ck/)
  })

  it("refuses a restore that is not attributed", async () => {
    await client.query(
      `INSERT INTO ubid_seed_seller_suspension
         (seller_id, previous_status, applied_status, reason, ruling_ref, suspended_by)
       VALUES ('sel_1', 'active', 'suspended', 'r', 'F-32', 'test')`
    )
    await expect(
      client.query(
        `UPDATE ubid_seed_seller_suspension SET restored_at = now() WHERE seller_id = 'sel_1'`
      )
    ).rejects.toThrow(/ubid_sss_restore_attributed_ck/)
  })

  it("keeps the prior status so a restore never has to guess it", async () => {
    await client.query(
      `INSERT INTO ubid_seed_seller_suspension
         (seller_id, previous_status, applied_status, reason, ruling_ref, suspended_by)
       VALUES ('sel_1', 'active', 'suspended', 'r', 'F-32', 'test')`
    )
    const { rows } = await client.query(
      `SELECT previous_status, restored_at FROM ubid_seed_seller_suspension`
    )
    expect(rows[0]).toMatchObject({ previous_status: "active", restored_at: null })
  })
})
