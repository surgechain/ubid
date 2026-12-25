/**
 * F-38 · The peso-price launch gate, against a real Postgres database whose
 * schema was cloned from the LIVE one.
 *
 * The POSITIVE CONTROL is the live defect itself, rebuilt: a USD demo
 * population with peso prices at exactly 56.0000x, no provenance, reachable by
 * a buyer. If the detector cannot see that and NAME it, every "clean" verdict
 * in this file is worthless, so that test runs first.
 *
 * The questions after it are the ones the ruling raises. Is a genuinely
 * seller-set population left alone? Can an FX_CONVERTED price exist without a
 * rate or a date? Does the launch assertion actually fail while an
 * unprovenanced buyer-visible peso price exists, and pass when none does? And
 * — the distinction the gate turns on — is an HONEST conversion, which also
 * produces one constant ratio, told apart from a multiplier?
 *
 * The harness schema comes from pg_attribute on the live database (see
 * ./live-schema.ts). Nothing here is hand-declared, and nothing here writes to
 * the live database: the live connection issues SELECTs against the system
 * catalogue only.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import {
  analyse,
  detect,
  KNOWN_SIGNATURES,
  MIN_PRICES,
  nameSignature,
} from "../detect"
import {
  assessLaunchGate,
  EXIT_FAIL,
  EXIT_PASS,
  EXIT_UNCHECKED,
  exitCodeFor,
  verdictFrom,
} from "../assert"
import { assertProvenance, fxConverted, sellerSet } from "../provenance"
import { FxProvenanceRejected } from "../errors"
import { readCurrencyPairs, readPhpPrices, type SqlRunner } from "../sql"
import { HARNESS_TABLES, liveSchemaDdl, triggerNamesOn } from "./live-schema"

jest.setTimeout(300000)

const MIGRATION = path.join(
  __dirname,
  "../../../../../../ops/migrations/2026-12-25-ubid-fx-provenance.sql"
)

const DB = `ubid_fx_test_${Date.now()}`

let live: Client
let client: Client
let db: SqlRunner

const envUrl = (): string | null => {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL
  const envFile = path.join(__dirname, "../../../../.env")
  if (!fs.existsSync(envFile)) return null
  for (const line of fs.readFileSync(envFile, "utf8").split("\n")) {
    const m = /^\s*DATABASE_URL\s*=\s*(.*)$/.exec(line)
    if (m) return m[1].trim().replace(/^["']|["']$/g, "")
  }
  return null
}

const conn = (database: string): Client => {
  const url = envUrl()
  if (url) {
    const parsed = new URL(url)
    // `integration-tests/.env.test` deliberately ships a DATABASE_URL with NO
    // password, because that file is tracked in git and the role is real (F-36).
    // Preferring the URL blindly therefore hands `pg` an empty password and the
    // suite dies in SASL before a single assertion runs. The password still has
    // to come from the environment, so fall back to it when the URL omits one.
    const fromUrl = decodeURIComponent(parsed.password || "")
    return new Client({
      host: parsed.hostname,
      port: Number(parsed.port || 5432),
      user: decodeURIComponent(parsed.username),
      password: fromUrl || process.env.DB_PASSWORD,
      database,
    })
  }
  return new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })
}

const liveDbName = (): string => {
  const url = envUrl()
  if (url) return new URL(url).pathname.replace(/^\//, "") || "mercur"
  return process.env.DB_NAME ?? "mercur"
}

let clonedDdl = ""

beforeAll(async () => {
  live = conn(liveDbName())
  await live.connect()
  clonedDdl = await liveSchemaDdl(live, HARNESS_TABLES)

  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`CREATE DATABASE "${DB}"`)
  await admin.end()

  client = conn(DB)
  await client.connect()
  await client.query(clonedDdl)
  db = { query: (text, values) => client.query(text, values as unknown[]) }
}, 180000)

afterAll(async () => {
  if (client) await client.end()
  if (live) await live.end()
  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`DROP DATABASE IF EXISTS "${DB}"`)
  await admin.end()
}, 180000)

const applyGateMigration = async () => {
  await client.query(fs.readFileSync(MIGRATION, "utf8"))
}

beforeEach(async () => {
  await client.query(`DROP VIEW IF EXISTS ubid_php_price_provenance`)
  await client.query(
    `DROP TABLE IF EXISTS ubid_price_provenance, ubid_fx_rate CASCADE`
  )
  await client.query(
    `TRUNCATE price_rule, price, product_variant_price_set, price_set,
              price_list, offer, product_variant, product_category_product,
              product_category, product, seller`
  )
  await applyGateMigration()
})

// ---------------------------------------------------------------------------
// Builders. Every required column the LIVE schema declares NOT NULL without a
// default is supplied here; forgetting one fails loudly, which is the point of
// cloning the schema rather than writing a convenient subset of it.
// ---------------------------------------------------------------------------

let seq = 0
const next = (prefix: string) => `${prefix}_${++seq}`

const addSeller = async (name = "stall"): Promise<string> => {
  const id = next("sel")
  await client.query(
    `INSERT INTO seller (id, name, handle, email, currency_code)
     VALUES ($1, $2, $3, $4, 'php')`,
    [id, name, id, `${id}@example.test`]
  )
  return id
}

const addCategory = async (): Promise<string> => {
  const id = next("pcat")
  await client.query(
    `INSERT INTO product_category (id, name, handle, mpath) VALUES ($1, $2, $3, $4)`,
    [id, id, id, id]
  )
  return id
}

interface VariantRefs {
  product_id: string
  variant_id: string
  price_set_id: string
}

const addVariant = async (
  opts: { status?: string; categoryId?: string; deletedProduct?: boolean } = {}
): Promise<VariantRefs> => {
  const productId = next("prod")
  const variantId = next("var")
  const priceSetId = next("pset")
  await client.query(
    `INSERT INTO product (id, title, handle, status, deleted_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      productId,
      productId,
      productId,
      opts.status ?? "published",
      opts.deletedProduct ? new Date() : null,
    ]
  )
  if (opts.categoryId) {
    await client.query(
      `INSERT INTO product_category_product (product_id, product_category_id)
       VALUES ($1, $2)`,
      [productId, opts.categoryId]
    )
  }
  await client.query(
    `INSERT INTO product_variant (id, title, product_id) VALUES ($1, $2, $3)`,
    [variantId, variantId, productId]
  )
  await client.query(`INSERT INTO price_set (id) VALUES ($1)`, [priceSetId])
  await client.query(
    `INSERT INTO product_variant_price_set (id, variant_id, price_set_id)
     VALUES ($1, $2, $3)`,
    [next("pvps"), variantId, priceSetId]
  )
  return { product_id: productId, variant_id: variantId, price_set_id: priceSetId }
}

const addOffer = async (
  sellerId: string,
  variant: VariantRefs,
  opts: { deleted?: boolean } = {}
): Promise<string> => {
  const id = next("offer")
  await client.query(
    `INSERT INTO offer (id, seller_id, variant_id, product_id, sku,
                        shipping_profile_id, created_by, deleted_at)
     VALUES ($1, $2, $3, $4, $5, 'sp_test', 'test', $6)`,
    [
      id,
      sellerId,
      variant.variant_id,
      variant.product_id,
      id,
      opts.deleted ? new Date() : null,
    ]
  )
  return id
}

/** A price on an offer's ladder: Mercur scopes it with an `offer_id` rule. */
const addPrice = async (
  priceSetId: string,
  currency: string,
  amount: number,
  offerId: string | null,
  idPrefix = "price"
): Promise<string> => {
  const id = next(idPrefix)
  await client.query(
    `INSERT INTO price (id, price_set_id, currency_code, amount, raw_amount, rules_count)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
    [
      id,
      priceSetId,
      currency,
      amount,
      JSON.stringify({ value: String(amount), precision: 20 }),
      offerId ? 1 : 0,
    ]
  )
  if (offerId) {
    await client.query(
      `INSERT INTO price_rule (id, price_id, attribute, operator, value, priority)
       VALUES ($1, $2, 'offer_id', 'eq', $3, 0)`,
      [next("prule"), id, offerId]
    )
  }
  return id
}

const recordSellerSet = async (priceId: string, who = "Mandaue stall") => {
  const record = sellerSet({
    price_id: priceId,
    currency_code: "php",
    set_by: who,
    reference: "counter price",
    recorded_by: "test",
  })
  await client.query(
    `INSERT INTO ubid_price_provenance
       (price_id, currency_code, basis, set_by, reference, recorded_by)
     VALUES ($1, $2, 'SELLER_SET', $3, $4, $5)`,
    [
      record.price_id,
      record.currency_code,
      record.set_by,
      record.reference,
      record.recorded_by,
    ]
  )
}

const recordFxRate = async (
  rate: number,
  source = "BSP reference rate",
  observed = "2026-12-24",
  base = "usd"
): Promise<string> => {
  const id = next("fxr")
  await client.query(
    `INSERT INTO ubid_fx_rate
       (id, base_currency, quote_currency, rate, source, observed_date, recorded_by)
     VALUES ($1, $2, 'php', $3, $4, $5, 'test')`,
    [id, base, rate, source, observed]
  )
  return id
}

const recordFxConverted = async (
  priceId: string,
  fxRateId: string,
  rate: number,
  source = "BSP reference rate",
  observed = "2026-12-24",
  base = "usd"
) => {
  const record = fxConverted({
    price_id: priceId,
    currency_code: "php",
    fx_rate_id: fxRateId,
    base_currency: base,
    rate,
    rate_source: source,
    observed_date: observed,
    recorded_by: "test",
  })
  await client.query(
    `INSERT INTO ubid_price_provenance
       (price_id, currency_code, basis, fx_rate_id, base_currency, rate,
        rate_source, observed_date, recorded_by)
     VALUES ($1, 'php', 'FX_CONVERTED', $2, $3, $4, $5, $6, 'test')`,
    [
      record.price_id,
      record.fx_rate_id,
      record.base_currency,
      record.rate,
      record.rate_source,
      record.observed_date,
    ]
  )
}

/**
 * The live defect, rebuilt: a USD price and a peso price cloned from it at a
 * fixed ratio, in the same price set, scoped by the same offer_id rule — the
 * exact shape ops/migrations/2026-09-02-php-offer-price-rules.sql produced.
 */
const buildClonePopulation = async (
  ratio: number,
  usdAmounts: readonly number[],
  opts: { sellerId?: string; categoryId?: string } = {}
): Promise<{ sellerId: string; phpPriceIds: string[] }> => {
  const sellerId = opts.sellerId ?? (await addSeller("eu demo seller"))
  const phpPriceIds: string[] = []
  for (const usd of usdAmounts) {
    const variant = await addVariant({ categoryId: opts.categoryId })
    const offerId = await addOffer(sellerId, variant)
    await addPrice(variant.price_set_id, "usd", usd, offerId)
    phpPriceIds.push(
      await addPrice(variant.price_set_id, "php", usd * ratio, offerId, "price_php")
    )
  }
  return { sellerId, phpPriceIds }
}

const mutationApplied = async (table: string): Promise<number> => {
  const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table}`)
  return Number(rows[0].n)
}

// ---------------------------------------------------------------------------

describe("the harness is the live schema, not a convenient copy of it", () => {
  it("cloned price with raw_amount NOT NULL, as the live database declares it", async () => {
    expect(clonedDdl).toMatch(/CREATE TABLE "price" \(/)
    expect(clonedDdl).toMatch(/"raw_amount" jsonb[^,]*NOT NULL/)
    expect(clonedDdl).toMatch(/"rules_count" integer DEFAULT 0/)
    // A bare insert without raw_amount must fail here exactly as in production.
    await expect(
      client.query(
        `INSERT INTO price (id, price_set_id, currency_code, amount)
         VALUES ('p_bad', 'ps_bad', 'php', 1)`
      )
    ).rejects.toThrow(/raw_amount/)
  })

  it("has NO price triggers, while the live database still has all three", async () => {
    expect(await triggerNamesOn(client, "price")).toEqual([])
    const liveTriggers = await triggerNamesOn(live, "price")
    expect(liveTriggers.sort()).toEqual([
      "ubid_price_recorder_del",
      "ubid_price_recorder_ins",
      "ubid_price_recorder_upd",
    ])
  })
})

describe("POSITIVE CONTROL — the real 56x clone, rebuilt and named", () => {
  it("names the F-38 signature and fails the launch gate on it", async () => {
    const usd = [19, 24.5, 39, 55, 89, 120, 249, 399]
    const { phpPriceIds } = await buildClonePopulation(56, usd)

    // 🔑 the population actually landed before anything is concluded from it
    expect(await mutationApplied("price")).toBe(usd.length * 2)
    expect(phpPriceIds).toHaveLength(usd.length)
    expect(await mutationApplied("ubid_price_provenance")).toBe(0)

    const report = await detect(db)
    expect(report.probed).toBe(true)
    expect(report.php_prices).toBe(usd.length)
    expect(report.buyer_visible_php_prices).toBe(usd.length)
    expect(report.by_basis.UNKNOWN).toBe(usd.length)

    const finding = report.multipliers.find(
      (f) => f.ratio === 56 && f.source_currency === "usd"
    )
    expect(finding).toBeDefined()
    expect(finding!.prices).toBe(usd.length)
    expect(finding!.unexplained_prices).toBe(usd.length)
    expect(finding!.buyer_visible_unexplained).toBe(usd.length)
    expect(finding!.description).toContain("56")
    expect(finding!.description).toContain(
      "the 2026-09-02 USD->PHP clone at 56.0000x"
    )
    expect(nameSignature(56, "usd")).toContain("F-38")
    expect(KNOWN_SIGNATURES.some((s) => s.ratio === 56)).toBe(true)

    const verdict = verdictFrom(report)
    expect(verdict.pass).toBe(false)
    expect(exitCodeFor(verdict)).toBe(EXIT_FAIL)
    expect(verdict.reasons.join("\n")).toMatch(/multiplier-derived/)
  })

  it("sees the clone through BOTH arms — paired and set-level", async () => {
    await buildClonePopulation(56, [19, 24.5, 39, 55, 89])
    const report = await detect(db)
    const kinds = new Set(
      report.multipliers
        .filter((f) => f.ratio === 56)
        .map((f) => f.kind)
    )
    expect(kinds.has("PAIRED_CONSTANT_RATIO")).toBe(true)
    expect(kinds.has("SET_CONSTANT_RATIO")).toBe(true)
  })
})

describe("a constant ratio is detected; a seller-set population is not", () => {
  it("detects an unnamed constant ratio", async () => {
    await buildClonePopulation(61.25, [10, 20, 35, 40, 77])
    const report = await detect(db)
    const finding = report.multipliers.find((f) => f.ratio === 61.25)
    expect(finding).toBeDefined()
    expect(finding!.description).not.toContain("F-38 ·")
    expect(nameSignature(61.25, "usd")).toBeNull()
    expect(verdictFrom(report).pass).toBe(false)
  })

  it("leaves a genuinely seller-set population alone, USD prices and all", async () => {
    const sellerId = await addSeller("Mandaue Electronics Hub")
    // Peso figures a person would actually write on a card, beside unrelated
    // USD demo prices on the same ladder. No constant explains them.
    const pairs: Array<[number, number]> = [
      [19, 995],
      [24.5, 1250],
      [39, 1899],
      [55, 2750],
      [89, 4495],
      [120, 5990],
    ]
    for (const [usd, php] of pairs) {
      const variant = await addVariant()
      const offerId = await addOffer(sellerId, variant)
      await addPrice(variant.price_set_id, "usd", usd, offerId)
      const phpId = await addPrice(variant.price_set_id, "php", php, offerId)
      await recordSellerSet(phpId)
    }

    expect(await mutationApplied("ubid_price_provenance")).toBe(pairs.length)

    const report = await detect(db)
    expect(report.by_basis.SELLER_SET).toBe(pairs.length)
    expect(report.by_basis.UNKNOWN).toBe(0)
    expect(report.multipliers).toEqual([])

    const verdict = verdictFrom(report)
    expect(verdict.reasons).toEqual([])
    expect(verdict.pass).toBe(true)
    expect(exitCodeFor(verdict)).toBe(EXIT_PASS)
  })
})

describe("an FX_CONVERTED price without a rate or a date is refused", () => {
  it("is refused by the DDL when the rate is missing", async () => {
    const fxId = await recordFxRate(56.2)
    await expect(
      client.query(
        `INSERT INTO ubid_price_provenance
           (price_id, currency_code, basis, fx_rate_id, base_currency,
            rate_source, observed_date, recorded_by)
         VALUES ('price_x', 'php', 'FX_CONVERTED', $1, 'usd',
                 'BSP reference rate', DATE '2026-12-24', 'test')`,
        [fxId]
      )
    ).rejects.toThrow(/ubid_pp_fx_shape_ck/)
  })

  it("is refused by the DDL when the observed date is missing", async () => {
    const fxId = await recordFxRate(56.2)
    await expect(
      client.query(
        `INSERT INTO ubid_price_provenance
           (price_id, currency_code, basis, fx_rate_id, base_currency, rate,
            rate_source, recorded_by)
         VALUES ('price_x', 'php', 'FX_CONVERTED', $1, 'usd', 56.2,
                 'BSP reference rate', 'test')`,
        [fxId]
      )
    ).rejects.toThrow(/ubid_pp_fx_shape_ck/)
  })

  it("is refused by the DDL when the source is blank", async () => {
    const fxId = await recordFxRate(56.2)
    await expect(
      client.query(
        `INSERT INTO ubid_price_provenance
           (price_id, currency_code, basis, fx_rate_id, base_currency, rate,
            rate_source, observed_date, recorded_by)
         VALUES ('price_x', 'php', 'FX_CONVERTED', $1, 'usd', 56.2,
                 '   ', DATE '2026-12-24', 'test')`,
        [fxId]
      )
    ).rejects.toThrow(/ubid_pp_fx_shape_ck/)
  })

  it("refuses a snapshot that does not match the observation it cites", async () => {
    const fxId = await recordFxRate(56.2)
    await expect(
      client.query(
        `INSERT INTO ubid_price_provenance
           (price_id, currency_code, basis, fx_rate_id, base_currency, rate,
            rate_source, observed_date, recorded_by)
         VALUES ('price_x', 'php', 'FX_CONVERTED', $1, 'usd', 56.0,
                 'BSP reference rate', DATE '2026-12-24', 'test')`,
        [fxId]
      )
    ).rejects.toThrow(/ubid_pp_fx_matches_source_fk/)
  })

  it("refuses an FX rate with no source, and one observed in the future", async () => {
    await expect(
      client.query(
        `INSERT INTO ubid_fx_rate
           (id, base_currency, quote_currency, rate, source, observed_date, recorded_by)
         VALUES ('fxr_x', 'usd', 'php', 56.2, '  ', DATE '2026-12-24', 'test')`
      )
    ).rejects.toThrow(/ubid_fxr_attributed_ck/)

    // now() cannot live in a CHECK, so the future-date rule is the library's.
    expect(() =>
      fxConverted(
        {
          price_id: "price_x",
          currency_code: "php",
          fx_rate_id: "fxr_x",
          base_currency: "usd",
          rate: 56.2,
          rate_source: "BSP reference rate",
          observed_date: "2027-06-01",
          recorded_by: "test",
        },
        "2026-12-25"
      )
    ).toThrow(/in the future/)
  })

  it("is refused in code before the write is even attempted", () => {
    const base = {
      basis: "FX_CONVERTED" as const,
      price_id: "price_x",
      currency_code: "php",
      fx_rate_id: "fxr_1",
      base_currency: "usd",
      rate: 56.2,
      rate_source: "BSP reference rate",
      observed_date: "2026-12-24",
      recorded_by: "test",
    }
    expect(() => assertProvenance(base, "2026-12-25")).not.toThrow()
    expect(() =>
      assertProvenance({ ...base, rate: NaN }, "2026-12-25")
    ).toThrow(FxProvenanceRejected)
    expect(() =>
      assertProvenance({ ...base, rate_source: " " }, "2026-12-25")
    ).toThrow(/a rate with no source is a hardcoded multiplier/)
    expect(() =>
      assertProvenance({ ...base, observed_date: "" }, "2026-12-25")
    ).toThrow(/a rate without a date is a multiplier/)
    expect(() =>
      assertProvenance({ ...base, fx_rate_id: "" }, "2026-12-25")
    ).toThrow(/recorded observation in ubid_fx_rate/)
  })
})

describe("the launch assertion", () => {
  it("fails while an unprovenanced buyer-visible peso price exists, and passes when none does", async () => {
    const sellerId = await addSeller()
    const variant = await addVariant()
    const offerId = await addOffer(sellerId, variant)
    const phpId = await addPrice(variant.price_set_id, "php", 1495, offerId)

    expect(await mutationApplied("price")).toBe(1)

    const failing = await assessLaunchGate(db)
    expect(failing.probed).toBe(true)
    expect(failing.pass).toBe(false)
    expect(failing.reasons.join("\n")).toMatch(/NO provenance record \(UNKNOWN\)/)
    expect(failing.report.unprovenanced).toHaveLength(1)
    expect(failing.report.unprovenanced[0].price_id).toBe(phpId)
    expect(failing.report.unprovenanced[0].buyer_visible).toBe(true)
    expect(exitCodeFor(failing)).toBe(EXIT_FAIL)

    await recordSellerSet(phpId)
    expect(await mutationApplied("ubid_price_provenance")).toBe(1)

    const passing = await assessLaunchGate(db)
    expect(passing.pass).toBe(true)
    expect(passing.reasons).toEqual([])
    expect(exitCodeFor(passing)).toBe(EXIT_PASS)
  })

  it("does not fail on an unprovenanced price no buyer can reach, but still reports it", async () => {
    const sellerId = await addSeller()
    const draft = await addVariant({ status: "draft" })
    const draftOffer = await addOffer(sellerId, draft)
    await addPrice(draft.price_set_id, "php", 1495, draftOffer)

    const deletedOfferVariant = await addVariant()
    const deadOffer = await addOffer(sellerId, deletedOfferVariant, {
      deleted: true,
    })
    await addPrice(deletedOfferVariant.price_set_id, "php", 2495, deadOffer)

    const orphan = await addVariant()
    await addPrice(orphan.price_set_id, "php", 3495, null)

    const verdict = await assessLaunchGate(db)
    expect(verdict.report.php_prices).toBe(3)
    expect(verdict.report.buyer_visible_php_prices).toBe(0)
    expect(verdict.report.unprovenanced).toHaveLength(3)
    expect(verdict.report.unprovenanced.every((u) => !u.buyer_visible)).toBe(true)
    expect(verdict.pass).toBe(true)
  })

  it("is NOT a pass when the gate cannot look", async () => {
    await client.query(`DROP VIEW IF EXISTS ubid_php_price_provenance`)
    const verdict = await assessLaunchGate(db)
    expect(verdict.probed).toBe(false)
    expect(verdict.pass).toBe(false)
    expect(verdict.reasons.join(" ")).toMatch(
      /2026-12-25-ubid-fx-provenance\.sql/
    )
    expect(exitCodeFor(verdict)).toBe(EXIT_UNCHECKED)
  })

  it("writes nothing — not one row, in any table", async () => {
    await buildClonePopulation(56, [19, 24.5, 39, 55, 89])
    const before = await client.query(
      `SELECT (SELECT count(*) FROM price)                 AS price,
              (SELECT count(*) FROM price_rule)            AS price_rule,
              (SELECT count(*) FROM ubid_price_provenance) AS prov,
              (SELECT count(*) FROM ubid_fx_rate)          AS fx`
    )
    await assessLaunchGate(db)
    await detect(db)
    const after = await client.query(
      `SELECT (SELECT count(*) FROM price)                 AS price,
              (SELECT count(*) FROM price_rule)            AS price_rule,
              (SELECT count(*) FROM ubid_price_provenance) AS prov,
              (SELECT count(*) FROM ubid_fx_rate)          AS fx`
    )
    expect(after.rows[0]).toEqual(before.rows[0])
  })
})

describe("an honest conversion also has one constant ratio", () => {
  it("passes when a recorded rate explains the ratio, and fails without it", async () => {
    const usd = [19, 24.5, 39, 55, 89, 120]
    const { phpPriceIds } = await buildClonePopulation(56.2, usd)

    const unexplained = verdictFrom(await detect(db))
    expect(unexplained.pass).toBe(false)

    const fxId = await recordFxRate(56.2)
    for (const id of phpPriceIds) {
      await recordFxConverted(id, fxId, 56.2)
    }
    expect(await mutationApplied("ubid_price_provenance")).toBe(usd.length)

    const explained = await assessLaunchGate(db)
    expect(explained.report.by_basis.FX_CONVERTED).toBe(usd.length)
    // The ratio is STILL reported — the shape has not changed — but nothing
    // about it is unexplained any more.
    const finding = explained.report.multipliers.find((f) => f.ratio === 56.2)
    expect(finding).toBeDefined()
    expect(finding!.unexplained_prices).toBe(0)
    expect(finding!.buyer_visible_unexplained).toBe(0)
    expect(explained.pass).toBe(true)
  })

  it("fails when the record claims a rate the arithmetic does not show", async () => {
    const usd = [19, 24.5, 39, 55, 89, 120]
    const { phpPriceIds } = await buildClonePopulation(56, usd)
    const fxId = await recordFxRate(56.2)
    for (const id of phpPriceIds) {
      await recordFxConverted(id, fxId, 56.2)
    }
    const verdict = await assessLaunchGate(db)
    expect(verdict.report.by_basis.FX_CONVERTED).toBe(usd.length)
    expect(verdict.pass).toBe(false)
    expect(verdict.reasons.join("\n")).toMatch(/multiplier-derived/)
  })
})

describe("the partitions, and where the detector stops seeing", () => {
  it("catches a ratio confined to ONE seller, which the global set arm misses", async () => {
    const guilty = await addSeller("cloner")
    await buildClonePopulation(56, [19, 24.5, 39, 55, 89, 120], {
      sellerId: guilty,
    })
    // An honest seller on the same catalogue, authored peso prices.
    const honest = await addSeller("Mandaue Electronics Hub")
    for (const [usd, php] of [
      [15, 777],
      [30, 1333],
      [60, 2111],
      [90, 4321],
    ] as Array<[number, number]>) {
      const variant = await addVariant()
      const offerId = await addOffer(honest, variant)
      await addPrice(variant.price_set_id, "usd", usd, offerId)
      await recordSellerSet(
        await addPrice(variant.price_set_id, "php", php, offerId)
      )
    }

    const report = await detect(db)

    // The set-level arm over the WHOLE catalogue is silent: one constant can
    // no longer explain every peso amount once authored prices sit beside the
    // converted ones.
    const globalSet = report.multipliers.filter(
      (f) => f.kind === "SET_CONSTANT_RATIO" && f.scope === "GLOBAL"
    )
    expect(globalSet).toEqual([])

    // The paired arm sees it, and names the seller it is confined to.
    const perSeller = report.multipliers.find(
      (f) => f.scope === "SELLER" && f.scope_id === guilty && f.ratio === 56
    )
    expect(perSeller).toBeDefined()
    expect(perSeller!.buyer_visible_unexplained).toBe(6)
    expect(verdictFrom(report).pass).toBe(false)
  })

  it("catches a ratio confined to one category", async () => {
    const category = await addCategory()
    await buildClonePopulation(56, [19, 24.5, 39, 55, 89], { categoryId: category })
    const report = await detect(db)
    const perCategory = report.multipliers.find(
      (f) => f.scope === "CATEGORY" && f.scope_id === category && f.ratio === 56
    )
    expect(perCategory).toBeDefined()
  })

  it("CANNOT see a population smaller than MIN_PRICES, and says so by silence", async () => {
    await buildClonePopulation(56, [19, 24.5])
    const report = await detect(db)
    expect(MIN_PRICES).toBe(3)
    expect(report.multipliers).toEqual([])
    // But the gate still fails, because the prices are UNKNOWN. Provenance is
    // what catches what arithmetic cannot.
    expect(verdictFrom(report).pass).toBe(false)
  })

  it("CANNOT see a jittered multiplier, and the provenance record is what catches it", async () => {
    const sellerId = await addSeller("jitter")
    // 56x, then nudged to a .99 ending — three ratios, not one.
    for (const [usd, php] of [
      [19, 1063.99],
      [24.5, 1371.99],
      [39, 2183.99],
      [55, 3079.99],
      [89, 4983.99],
    ] as Array<[number, number]>) {
      const variant = await addVariant()
      const offerId = await addOffer(sellerId, variant)
      await addPrice(variant.price_set_id, "usd", usd, offerId)
      await addPrice(variant.price_set_id, "php", php, offerId)
    }
    const report = await detect(db)
    expect(report.multipliers).toEqual([])
    expect(report.by_basis.UNKNOWN).toBe(5)
    expect(verdictFrom(report).pass).toBe(false)
  })

  it("CANNOT see a conversion whose source row is not in the database", async () => {
    const sellerId = await addSeller("offline converter")
    for (const php of [1064, 1372, 2184, 3080, 4984]) {
      const variant = await addVariant()
      const offerId = await addOffer(sellerId, variant)
      await addPrice(variant.price_set_id, "php", php, offerId)
    }
    const report = await detect(db)
    expect(await readCurrencyPairs(db)).toEqual([])
    expect(report.multipliers).toEqual([])
    // Only the absent provenance record stands between this and a launch.
    expect(report.unprovenanced).toHaveLength(5)
    expect(verdictFrom(report).pass).toBe(false)
  })
})

describe("the report's own bookkeeping", () => {
  it("reports an orphaned provenance row and never deletes it", async () => {
    await client.query(
      `INSERT INTO ubid_price_provenance
         (price_id, currency_code, basis, set_by, reference, recorded_by)
       VALUES ('price_gone', 'php', 'SELLER_SET', 'someone', 'a card', 'test')`
    )
    const report = await detect(db)
    expect(report.orphaned_provenance).toEqual(["price_gone"])
    expect(await mutationApplied("ubid_price_provenance")).toBe(1)
  })

  it("analyse() rules the same way on rows read from the database", async () => {
    await buildClonePopulation(56, [19, 24.5, 39, 55, 89])
    const prices = await readPhpPrices(db)
    const pairs = await readCurrencyPairs(db)
    expect(prices).toHaveLength(5)
    expect(pairs).toHaveLength(5)
    const report = analyse(prices, pairs)
    expect(report.multipliers.some((f) => f.ratio === 56)).toBe(true)
    expect(verdictFrom(report).pass).toBe(false)
  })
})
