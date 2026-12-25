/**
 * Offer visibility and the page boundary, against a real PostgreSQL.
 *
 * The claims under test: a public price surface speaks only for offers whose
 * seller is visible, and it never answers a partial list as though it were
 * complete.
 */

import { Client } from "pg"

import {
  MAX_OFFERS, visibleOfferIdsByIds, visibleOfferIdsForProduct,
} from "../visible-offers"

const DB = `ubid_visoffer_test_${Date.now()}`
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

const SCHEMA = `
  CREATE TABLE seller (
    id text PRIMARY KEY, status text NOT NULL,
    closed_from timestamptz, closed_to timestamptz, deleted_at timestamptz);
  CREATE TABLE offer (
    id text PRIMARY KEY, seller_id text NOT NULL, product_id text,
    deleted_at timestamptz);`

const addSeller = (id: string, over: Record<string, unknown> = {}) =>
  client.query(
    `INSERT INTO seller (id, status, closed_from, closed_to, deleted_at)
     VALUES ($1,$2,$3,$4,$5)`,
    [id, over.status ?? "open", over.closed_from ?? null,
      over.closed_to ?? null, over.deleted_at ?? null]
  )

const addOffer = (id: string, seller_id: string, product_id: string, deleted = false) =>
  client.query(
    `INSERT INTO offer (id, seller_id, product_id, deleted_at)
     VALUES ($1,$2,$3,$4)`,
    [id, seller_id, product_id, deleted ? new Date() : null]
  )

/** Zero-padded so lexical id order matches insertion order. */
const offerId = (n: number) => `offer_${String(n).padStart(4, "0")}`

beforeAll(async () => {
  const a = conn("postgres"); await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`); await a.end()
  client = conn(DB); await client.connect()
  await client.query(SCHEMA)
}, 60000)

afterAll(async () => {
  if (client) await client.end()
  const a = conn("postgres"); await a.connect()
  await a.query(`DROP DATABASE IF EXISTS "${DB}"`); await a.end()
}, 60000)

beforeEach(async () => {
  await client.query("DELETE FROM offer")
  await client.query("DELETE FROM seller")
})

describe("a partial answer says so", () => {
  it("🔑 reports TRUNCATED rather than quietly dropping offers past the cap", async () => {
    // The cap used to be a bare LIMIT 50 with nothing to mark it, so a product
    // with more offers than that got a confident, complete-looking response
    // that was silently missing some — and a live product already carries 48.
    await addSeller("sel_1")
    for (let i = 1; i <= MAX_OFFERS + 7; i++) {
      await addOffer(offerId(i), "sel_1", "prod_big")
    }
    const page = await visibleOfferIdsForProduct(knex, "prod_big")
    expect(page.ids).toHaveLength(MAX_OFFERS)
    expect(page.has_more).toBe(true)
    expect(page.next_cursor).toBe(offerId(MAX_OFFERS))
  })

  it("says nothing was truncated when the page IS the whole list", async () => {
    // The positive control: a flag that is always true reports nothing. One
    // offer under the cap must come back complete.
    await addSeller("sel_2")
    for (let i = 1; i <= MAX_OFFERS - 1; i++) {
      await addOffer(offerId(i), "sel_2", "prod_small")
    }
    const page = await visibleOfferIdsForProduct(knex, "prod_small")
    expect(page.ids).toHaveLength(MAX_OFFERS - 1)
    expect(page.has_more).toBe(false)
    expect(page.next_cursor).toBeNull()
  })

  it("is exact at the boundary — exactly MAX_OFFERS is complete, not truncated", async () => {
    await addSeller("sel_3")
    for (let i = 1; i <= MAX_OFFERS; i++) {
      await addOffer(offerId(i), "sel_3", "prod_exact")
    }
    const page = await visibleOfferIdsForProduct(knex, "prod_exact")
    expect(page.ids).toHaveLength(MAX_OFFERS)
    expect(page.has_more).toBe(false)
    expect(page.next_cursor).toBeNull()
  })

  it("🔑 the cursor walks the WHOLE list with no gap and no repeat", async () => {
    // Stating the truncation is only half of it: the caller must be able to
    // reach the offers that were left out.
    const total = MAX_OFFERS * 2 + 3
    await addSeller("sel_4")
    for (let i = 1; i <= total; i++) {
      await addOffer(offerId(i), "sel_4", "prod_walk")
    }

    const seen: string[] = []
    let cursor: string | null = null
    for (let guard = 0; guard < 10; guard++) {
      const page: Awaited<ReturnType<typeof visibleOfferIdsForProduct>> =
        await visibleOfferIdsForProduct(knex, "prod_walk", cursor)
      seen.push(...page.ids)
      if (!page.has_more) break
      cursor = page.next_cursor
    }

    expect(seen).toHaveLength(total)
    expect(new Set(seen).size).toBe(total)
    expect(seen).toEqual(
      Array.from({ length: total }, (_, i) => offerId(i + 1))
    )
  })
})

describe("visibility is applied on both doors", () => {
  const hidden = [
    ["a suspended seller", { status: "suspended" }],
    ["a terminated seller", { status: "terminated" }],
    ["a seller awaiting approval", { status: "pending_approval" }],
    ["a soft-deleted seller", { deleted_at: new Date() }],
  ] as const

  it.each(hidden)("hides %s from both doors", async (_label, over) => {
    await addSeller("sel_vis", {})
    await addSeller("sel_hid", over)
    await addOffer("offer_vis", "sel_vis", "prod_mix")
    await addOffer("offer_hid", "sel_hid", "prod_mix")

    expect((await visibleOfferIdsForProduct(knex, "prod_mix")).ids).toEqual(["offer_vis"])
    expect(await visibleOfferIdsByIds(knex, ["offer_vis", "offer_hid"])).toEqual(["offer_vis"])
  })

  it("hides a seller inside a scheduled closure, on both doors", async () => {
    // Vacation mode is seller-settable, so it must close this door too.
    await addSeller("sel_open")
    await addSeller("sel_away", {
      closed_from: new Date(Date.now() - 86400000),
      closed_to: new Date(Date.now() + 86400000),
    })
    await addOffer("offer_open", "sel_open", "prod_clo")
    await addOffer("offer_away", "sel_away", "prod_clo")

    expect((await visibleOfferIdsForProduct(knex, "prod_clo")).ids).toEqual(["offer_open"])
    expect(await visibleOfferIdsByIds(knex, ["offer_open", "offer_away"])).toEqual(["offer_open"])
  })

  it("hides a soft-deleted OFFER, on both doors", async () => {
    // 98 soft-deleted offers still carry live price rows, so this is reachable.
    await addSeller("sel_sd")
    await addOffer("offer_live", "sel_sd", "prod_sd")
    await addOffer("offer_gone", "sel_sd", "prod_sd", true)

    expect((await visibleOfferIdsForProduct(knex, "prod_sd")).ids).toEqual(["offer_live"])
    expect(await visibleOfferIdsByIds(knex, ["offer_live", "offer_gone"])).toEqual(["offer_live"])
  })

  it("returns nothing for no ids rather than querying for everything", async () => {
    await addSeller("sel_empty")
    await addOffer("offer_e", "sel_empty", "prod_e")
    expect(await visibleOfferIdsByIds(knex, [])).toEqual([])
  })
})
