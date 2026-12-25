/**
 * Phase 3 · the "Trending" and "Best deals" shelves, against a real PostgreSQL.
 *
 * ⛔ NOT RUN. These tests were written alongside the code and have NOT been
 * executed — the build host is shared and was under load, so the supervisor
 * runs them. Treat every expectation below as unverified until it has.
 *
 * The claims under test are almost all NEGATIVE, because the design rule for
 * this card is a prohibition: a shelf may only say what the rows already say.
 *
 *   * a catalogue with no activity gets an EMPTY shelf, never padding;
 *   * the ranking equals the real event and order counts, exactly;
 *   * activity older than the 24h window does not count;
 *   * a suspended or vacation-closed seller's offer never ranks, even when it
 *     is the busiest thing in the catalogue;
 *   * an unsubstantiated discount never ranks on best-deals, and no percentage
 *     for it appears anywhere in the response;
 *   * a flag that is off returns nothing, and reads nothing.
 *
 * The positive controls are what stop all of that from passing on a shelf that
 * simply never works: genuine activity must rank in the right order with the
 * real counts, and a genuine substantiated discount must rank with the real
 * percentage.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { establishBaseline, substantiateDiscount } from "../../ubid-price-history"
import { soldSince } from "../../ubid-engagement/scarcity"
import {
  DEFAULT_WEIGHTS,
  compareItems,
  eventCountsSince,
  offersWithObservedPriceChange,
  realActivity,
  salesSince,
  scoreFrom,
  trendingShelf,
  bestDealsShelf,
  visibleAmong,
} from "../index"
import type { Shelf, ShelfItem, SqlRunner } from "../index"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_trending_test_${Date.now()}`
let client: Client

const conn = (database: string) =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })

/** Every statement the code under test issues, so "no query ran" is checkable. */
let sqlLog: string[] = []

const knex: SqlRunner = {
  raw: async (sql: string, binds: Record<string, unknown> = {}) => {
    sqlLog.push(sql)
    const names: string[] = []
    const text = sql.replace(/(?<!:):(\w+)/g, (_m, name: string) => {
      names.push(name)
      return `$${names.length}`
    })
    const res = await client.query(
      text,
      names.map((n) => binds[n])
    )
    return { rows: res.rows }
  },
}

/**
 * Only the columns these reads actually touch, of the real Medusa/Mercur
 * tables — the same approach the Phase 0 and Phase 1 harnesses take.
 */
const SCHEMA = `
  CREATE TABLE seller (
    id text PRIMARY KEY, status text NOT NULL,
    closed_from timestamptz, closed_to timestamptz, deleted_at timestamptz);
  CREATE TABLE offer (
    id text PRIMARY KEY, seller_id text NOT NULL, product_id text,
    variant_id text, deleted_at timestamptz);
  CREATE TABLE "order" (
    id text PRIMARY KEY, version integer NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    canceled_at timestamptz, deleted_at timestamptz);
  CREATE TABLE order_line_item (
    id text PRIMARY KEY);
  CREATE TABLE order_item (
    id text PRIMARY KEY, item_id text NOT NULL, order_id text NOT NULL,
    version integer NOT NULL DEFAULT 1, quantity numeric NOT NULL DEFAULT 0);
  CREATE TABLE order_order_line_item_offer_offer (
    offer_id text NOT NULL, order_line_item_id text NOT NULL, deleted_at timestamptz);
  CREATE TABLE price (
    id text PRIMARY KEY, title text, price_set_id text,
    currency_code text NOT NULL, amount numeric, min_quantity numeric,
    max_quantity numeric, rules_count integer DEFAULT 0, price_list_id text,
    created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
    deleted_at timestamptz);
  CREATE TABLE price_rule (
    id text PRIMARY KEY, price_id text, attribute text, value text,
    deleted_at timestamptz);
  CREATE TABLE price_list (
    id text PRIMARY KEY, title text, status text, type text,
    starts_at timestamptz, ends_at timestamptz, deleted_at timestamptz,
    updated_at timestamptz DEFAULT now());
  CREATE TABLE price_list_rule (
    id text PRIMARY KEY, price_list_id text, deleted_at timestamptz);`

// ── fixtures ──────────────────────────────────────────────────────────────

const addSeller = (id: string, over: Record<string, unknown> = {}) =>
  client.query(
    `INSERT INTO seller (id, status, closed_from, closed_to, deleted_at)
     VALUES ($1,$2,$3,$4,$5)`,
    [
      id,
      over.status ?? "open",
      over.closed_from ?? null,
      over.closed_to ?? null,
      over.deleted_at ?? null,
    ]
  )

const addOffer = (
  id: string,
  seller_id: string,
  product_id: string,
  over: { variant_id?: string; deleted?: boolean } = {}
) =>
  client.query(
    `INSERT INTO offer (id, seller_id, product_id, variant_id, deleted_at)
     VALUES ($1,$2,$3,$4,$5)`,
    [
      id,
      seller_id,
      product_id,
      over.variant_id ?? `var_${id}`,
      over.deleted ? new Date() : null,
    ]
  )

let eventSeq = 0

/** `n` real events of one type, at a real instant in the past. */
const addEvents = async (
  type: "PRODUCT_VIEW" | "ADD_TO_CART",
  ref_type: "offer" | "product" | "variant",
  ref_id: string,
  n: number,
  minutes_ago = 5
) => {
  for (let i = 0; i < n; i++) {
    await client.query(
      `INSERT INTO ubid_engagement_event
         (session_ref, type, ref_type, ref_id, occurred_at)
       VALUES ($1,$2,$3,$4,$5)`,
      [
        `sess_${eventSeq++}`,
        type,
        ref_type,
        ref_id,
        new Date(Date.now() - minutes_ago * 60_000),
      ]
    )
  }
}

let orderSeq = 0

const addSale = async (offer_id: string, quantity: number, minutes_ago = 30) => {
  const id = `ord_${orderSeq++}`
  await client.query(`INSERT INTO "order" (id, created_at) VALUES ($1,$2)`, [
    id,
    new Date(Date.now() - minutes_ago * 60_000),
  ])
  await client.query(
    `INSERT INTO order_line_item (id) VALUES ($1)`, [`oli_${id}`]
  )
  await client.query(
    `INSERT INTO order_item (id, item_id, order_id, quantity) VALUES ($1,$2,$3,$4)`,
    [`oi_${id}`, `oli_${id}`, id, quantity]
  )
  await client.query(
    `INSERT INTO order_order_line_item_offer_offer (offer_id, order_line_item_id)
     VALUES ($1,$2)`,
    [offer_id, `oli_${id}`]
  )
}

let priceSeq = 0

/** A price row for an offer. The C-12 trigger records it as CREATED. */
const addPrice = async (
  offer_id: string,
  amount: number,
  opts: { list?: string | null; cur?: string } = {}
) => {
  const id = `price_${++priceSeq}`
  await client.query(
    `INSERT INTO price (id, currency_code, amount, price_list_id)
     VALUES ($1,$2,$3,$4)`,
    [id, opts.cur ?? "php", amount, opts.list ?? null]
  )
  await client.query(
    `INSERT INTO price_rule (id, price_id, attribute, value)
     VALUES ($1,$2,'offer_id',$3)`,
    [`pr_${priceSeq}`, id, offer_id]
  )
  return id
}

/** A price row inserted with the recorder OFF, so no observed history exists. */
const addUnrecordedPrice = async (offer_id: string, amount: number) => {
  await client.query("ALTER TABLE price DISABLE TRIGGER ubid_price_recorder_ins")
  const id = await addPrice(offer_id, amount)
  await client.query("ALTER TABLE price ENABLE TRIGGER ubid_price_recorder_ins")
  return id
}

const dropPriceTo = (price_id: string, amount: number) =>
  client.query(`UPDATE price SET amount = $2 WHERE id = $1`, [price_id, amount])

const addList = (
  id: string,
  opts: { status?: string; starts?: string | null; ends?: string | null } = {}
) =>
  client.query(
    `INSERT INTO price_list (id, title, status, type, starts_at, ends_at)
     VALUES ($1,$1,$2,'sale',$3,$4)`,
    [id, opts.status ?? "active", opts.starts ?? null, opts.ends ?? null]
  )

const enableFlag = (key: string, config: Record<string, unknown> = {}) =>
  client.query(
    `UPDATE ubid_engagement_flag SET enabled = true,
       config = config || $2::jsonb WHERE key = $1`,
    [key, JSON.stringify(config)]
  )

const itemFor = (shelf: Shelf, offer_id: string): ShelfItem | undefined =>
  shelf.items.find((i) => i.offer_id === offer_id)

// ── bootstrap ─────────────────────────────────────────────────────────────

beforeAll(async () => {
  const a = conn("postgres")
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()
  client = conn(DB)
  await client.connect()
  // The Medusa-shaped tables first: the C-12 recorder hangs triggers on `price`.
  await client.query(SCHEMA)
  for (const f of [
    "2026-09-04-ubid-price-history.sql",
    "2026-12-25-ubid-engagement.sql",
    "2026-12-25-ubid-trending.sql",
  ]) {
    await client.query(fs.readFileSync(path.join(MIGRATIONS, f), "utf8"))
  }
}, 60000)

afterAll(async () => {
  if (client) await client.end()
  const a = conn("postgres")
  await a.connect()
  await a.query(`DROP DATABASE IF EXISTS "${DB}"`)
  await a.end()
}, 60000)

beforeEach(async () => {
  sqlLog = []
  await client.query("TRUNCATE ubid_engagement_event")
  await client.query(
    `DELETE FROM order_order_line_item_offer_offer;
     DELETE FROM order_item;
     DELETE FROM order_line_item;
     DELETE FROM "order";
     DELETE FROM price_rule;
     DELETE FROM price_list_rule;`
  )
  // The recorder fires on DELETE too, and history is append-only, so the
  // history rows are cleared with the trigger lifted rather than cascaded.
  await client.query("ALTER TABLE price DISABLE TRIGGER ubid_price_recorder_del")
  await client.query("DELETE FROM price")
  await client.query("ALTER TABLE price ENABLE TRIGGER ubid_price_recorder_del")
  await client.query("DELETE FROM price_list")
  await client.query("ALTER TABLE ubid_price_history DISABLE TRIGGER ubid_ph_no_delete")
  await client.query("DELETE FROM ubid_price_history")
  await client.query("ALTER TABLE ubid_price_history ENABLE TRIGGER ubid_ph_no_delete")
  await client.query("DELETE FROM offer")
  await client.query("DELETE FROM seller")
  await client.query(
    `UPDATE ubid_engagement_flag SET enabled = false
      WHERE key IN ('trending_shelf','best_deals_shelf')`
  )
})

// ─────────────────────────────────────────────────────────────────────────
describe("⛔ the flag gates everything", () => {
  it("returns an empty shelf and reads NO activity when trending is off", async () => {
    await addSeller("sel_1")
    await addOffer("offer_1", "sel_1", "prod_1")
    await addEvents("PRODUCT_VIEW", "product", "prod_1", 50)
    await addSale("offer_1", 9)

    const shelf = await trendingShelf(knex)

    expect(shelf.items).toEqual([])
    expect(shelf.empty_reason).toBe("flag off")
    expect(shelf.truncated).toBe(false)
    // Flags off means no UI AND no query: the only statement issued is the
    // flag read itself.
    expect(sqlLog.some((s) => s.includes("ubid_engagement_event"))).toBe(false)
    expect(sqlLog.some((s) => s.includes('"order"'))).toBe(false)
  })

  it("returns an empty shelf and reads NO prices when best-deals is off", async () => {
    await addSeller("sel_2")
    await addOffer("offer_2", "sel_2", "prod_2")
    const base = await addPrice("offer_2", 2000)
    await dropPriceTo(base, 1000)

    const shelf = await bestDealsShelf(knex)

    expect(shelf.items).toEqual([])
    expect(shelf.empty_reason).toBe("flag off")
    expect(sqlLog.some((s) => s.includes("ubid_price_history"))).toBe(false)
  })

  it("the two flags are independent — one on does not switch the other on", async () => {
    await enableFlag("trending_shelf")
    expect((await bestDealsShelf(knex)).empty_reason).toBe("flag off")
  })
})

// ─────────────────────────────────────────────────────────────────────────
describe("⛔ a quiet catalogue gets an EMPTY shelf, never padding", () => {
  beforeEach(async () => {
    await enableFlag("trending_shelf")
    await enableFlag("best_deals_shelf")
  })

  it("returns zero items for a catalogue with no activity at all", async () => {
    // A real, visible, perfectly sellable catalogue — and nothing has happened.
    await addSeller("sel_quiet")
    for (let i = 1; i <= 20; i++) {
      await addOffer(`offer_q${i}`, "sel_quiet", `prod_q${i}`)
      await addPrice(`offer_q${i}`, 1000 + i)
    }

    const shelf = await trendingShelf(knex)

    expect(shelf.items).toHaveLength(0)
    expect(shelf.empty_reason).toBe("no real activity in the window")
    // Nothing was withheld, so nothing is claimed to have been.
    expect(shelf.truncated).toBe(false)
    // The window is still stated, so the emptiness is checkable.
    expect(new Date(shelf.window_end).getTime()).toBeGreaterThan(
      new Date(shelf.window_start).getTime()
    )
  })

  it("returns FEWER items than the limit rather than topping the shelf up", async () => {
    // The limit is 12. Two offers saw real activity. The shelf has two items —
    // it does not reach for ten more.
    await addSeller("sel_two")
    await addOffer("offer_t1", "sel_two", "prod_t1")
    await addOffer("offer_t2", "sel_two", "prod_t2")
    for (let i = 3; i <= 20; i++) {
      await addOffer(`offer_t${i}`, "sel_two", `prod_t${i}`)
    }
    await addEvents("PRODUCT_VIEW", "offer", "offer_t1", 4)
    await addEvents("PRODUCT_VIEW", "offer", "offer_t2", 2)

    const shelf = await trendingShelf(knex)

    expect(shelf.items.map((i) => i.offer_id)).toEqual(["offer_t1", "offer_t2"])
    expect(shelf.truncated).toBe(false)
  })

  it("an offer with zero real activity never appears beside one that has some", async () => {
    // Two offers of the SAME product: only one was added to a cart, and the
    // other must not inherit a score it did not earn.
    await addSeller("sel_same")
    await addOffer("offer_x", "sel_same", "prod_shared")
    await addOffer("offer_y", "sel_same", "prod_shared")
    await addEvents("ADD_TO_CART", "offer", "offer_x", 3)

    const shelf = await trendingShelf(knex)

    expect(shelf.items.map((i) => i.offer_id)).toEqual(["offer_x"])
    expect(itemFor(shelf, "offer_y")).toBeUndefined()
  })

  it("⛔ a candidate that scores ZERO is dropped, not shown with an empty signal", async () => {
    // A zero-quantity order line is a real row — an item removed in a later
    // order version keeps its link and reports quantity 0. It makes the offer
    // a CANDIDATE (the sale read returns it) while proving no activity at all,
    // which is exactly the state the `score <= 0` guard exists for: the offer
    // reached the ranker because something adjacent moved, and must be dropped
    // rather than padded onto the shelf wearing an empty signal.
    await addSeller("sel_zero")
    await addOffer("offer_zero", "sel_zero", "prod_zero")
    await addOffer("offer_real", "sel_zero", "prod_real")
    await addSale("offer_zero", 0)
    await addEvents("ADD_TO_CART", "offer", "offer_real", 2)

    // The candidate set itself refuses it — the guard is in realActivity, not
    // only in whatever the shelf does with the list afterwards.
    const until = new Date()
    const candidates = await realActivity(knex, {
      since: new Date(until.getTime() - 24 * 3600_000),
      until,
      weights: DEFAULT_WEIGHTS,
      cap: 100,
    })
    expect(candidates.map((c) => c.offer_id)).toEqual(["offer_real"])

    const shelf = await trendingShelf(knex)
    expect(shelf.items.map((i) => i.offer_id)).toEqual(["offer_real"])
    expect(itemFor(shelf, "offer_zero")).toBeUndefined()
    // Every item on the shelf earned its place: no zero-score passengers.
    for (const item of shelf.items) {
      expect(item.signal.score).toBeGreaterThan(0)
    }
  })

  it("⛔ zeroed weights empty the shelf — they do not reorder it by offer id", async () => {
    // Weights are operator config and `configInt` accepts 0, so every weight
    // can legitimately be zero. Then every candidate scores 0 and nothing has
    // been shown to be trending. Dropping the `score <= 0` guard here does not
    // merely admit one passenger: it admits EVERY candidate at score 0, and
    // the total-order comparator falls through to the offer id — a shelf
    // ranked by id, which is the one ranking this module forbids.
    await addSeller("sel_w")
    await addOffer("offer_w_b", "sel_w", "prod_w_b")
    await addOffer("offer_w_a", "sel_w", "prod_w_a")
    await addEvents("PRODUCT_VIEW", "offer", "offer_w_b", 9)
    await addEvents("ADD_TO_CART", "offer", "offer_w_a", 4)

    const until = new Date()
    const since = new Date(until.getTime() - 24 * 3600_000)
    const zeroed = { view: 0, add_to_cart: 0, unit_sold: 0 }

    // Positive control: the same rows DO produce candidates under real weights.
    expect(
      (await realActivity(knex, { since, until, weights: DEFAULT_WEIGHTS, cap: 100 })).length
    ).toBe(2)

    expect(
      await realActivity(knex, { since, until, weights: zeroed, cap: 100 })
    ).toEqual([])
  })

  it("best-deals is empty when no candidate's discount can be substantiated", async () => {
    await addSeller("sel_nodeal")
    await addOffer("offer_nd", "sel_nodeal", "prod_nd")
    // One price, never changed: there is no discount, so there is no deal.
    await addPrice("offer_nd", 1500)

    const shelf = await bestDealsShelf(knex)

    expect(shelf.items).toEqual([])
    expect(shelf.empty_reason).toMatch(/no substantiated discount/)
  })
})

// ─────────────────────────────────────────────────────────────────────────
describe("✅ POSITIVE CONTROL — genuine activity ranks in the right order", () => {
  beforeEach(async () => {
    await enableFlag("trending_shelf")
    await addSeller("sel_live")
    await addOffer("offer_a", "sel_live", "prod_a")
    await addOffer("offer_b", "sel_live", "prod_b")
    await addOffer("offer_c", "sel_live", "prod_c")

    // offer_a: 10 real product views                → 10 * 1          = 10
    await addEvents("PRODUCT_VIEW", "product", "prod_a", 10)
    // offer_b: 2 real views + 3 real adds-to-cart   → 2 + 3 * 5       = 17
    await addEvents("PRODUCT_VIEW", "offer", "offer_b", 2)
    await addEvents("ADD_TO_CART", "offer", "offer_b", 3)
    // offer_c: 1 real view + 2 real units sold      → 1 + 2 * 20      = 41
    await addEvents("PRODUCT_VIEW", "offer", "offer_c", 1)
    await addSale("offer_c", 2)
  })

  it("ranks by the real signal, strongest intent first", async () => {
    const shelf = await trendingShelf(knex)
    expect(shelf.items.map((i) => i.offer_id)).toEqual([
      "offer_c",
      "offer_b",
      "offer_a",
    ])
  })

  it("🔑 the counts returned ARE the row counts — not approximations", async () => {
    const shelf = await trendingShelf(knex)

    expect(itemFor(shelf, "offer_a")!.signal).toMatchObject({
      views_24h: 10,
      adds_to_cart_24h: 0,
      units_sold_24h: 0,
      orders_24h: 0,
      // A view event names the product page, so the count is the product's.
      grain: "product",
      score: 10,
    })
    expect(itemFor(shelf, "offer_b")!.signal).toMatchObject({
      views_24h: 2,
      adds_to_cart_24h: 3,
      units_sold_24h: 0,
      grain: "offer",
      score: 17,
    })
    expect(itemFor(shelf, "offer_c")!.signal).toMatchObject({
      views_24h: 1,
      adds_to_cart_24h: 0,
      units_sold_24h: 2,
      orders_24h: 1,
      score: 41,
    })
  })

  it("🔑 every score is recomputable from the counts and weights beside it", async () => {
    // This is what "the signal is exposed so it is auditable" has to mean: a
    // caller can redo the arithmetic and disagree with the ranking.
    const shelf = await trendingShelf(knex)
    expect(shelf.weights).toEqual(DEFAULT_WEIGHTS)
    for (const item of shelf.items) {
      expect(item.signal.weights).toEqual(shelf.weights)
      expect(item.signal.score).toBe(scoreFrom(item.signal, item.signal.weights))
    }
  })

  it("carries the identity a storefront needs to render the item", async () => {
    const shelf = await trendingShelf(knex)
    expect(itemFor(shelf, "offer_c")).toMatchObject({
      product_id: "prod_c",
      variant_id: "var_offer_c",
    })
  })

  it("is deterministic — two reads of the same rows give the same shelf", async () => {
    const a = await trendingShelf(knex)
    const b = await trendingShelf(knex)
    expect(b.items.map((i) => i.offer_id)).toEqual(a.items.map((i) => i.offer_id))
    expect(b.items.map((i) => i.signal.score)).toEqual(
      a.items.map((i) => i.signal.score)
    )
  })

  it("breaks a tie on the offer id, never on chance", async () => {
    const tie = (offer_id: string, score: number): ShelfItem => ({
      offer_id,
      product_id: null,
      variant_id: null,
      signal: {
        views_24h: score,
        adds_to_cart_24h: 0,
        units_sold_24h: 0,
        orders_24h: 0,
        grain: "offer",
        weights: DEFAULT_WEIGHTS,
        score,
      },
    })
    expect(
      [tie("offer_z", 5), tie("offer_a", 5)].sort(compareItems).map((i) => i.offer_id)
    ).toEqual(["offer_a", "offer_z"])
  })

  it("honours a smaller limit but reports that real items were dropped", async () => {
    const shelf = await trendingShelf(knex, { limit: 2 })
    expect(shelf.items.map((i) => i.offer_id)).toEqual(["offer_c", "offer_b"])
    expect(shelf.truncated).toBe(true)
  })

  it("a caller cannot raise the operator's ceiling", async () => {
    await client.query(
      `UPDATE ubid_engagement_flag SET config = config || '{"limit": 1}'::jsonb
        WHERE key = 'trending_shelf'`
    )
    const shelf = await trendingShelf(knex, { limit: 50 })
    expect(shelf.items).toHaveLength(1)
    expect(shelf.truncated).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────
describe("⛔ the 24h window is real", () => {
  beforeEach(async () => {
    await enableFlag("trending_shelf")
    await addSeller("sel_w")
    await addOffer("offer_old", "sel_w", "prod_old")
    await addOffer("offer_new", "sel_w", "prod_new")
  })

  it("excludes events older than 24 hours", async () => {
    await addEvents("PRODUCT_VIEW", "offer", "offer_old", 100, 25 * 60)
    await addEvents("PRODUCT_VIEW", "offer", "offer_new", 1, 60)

    const shelf = await trendingShelf(knex)

    // Yesterday's 100 views are not today's trend.
    expect(shelf.items.map((i) => i.offer_id)).toEqual(["offer_new"])
    expect(itemFor(shelf, "offer_new")!.signal.views_24h).toBe(1)
  })

  it("counts an event from 23 hours ago and drops its twin from 25", async () => {
    await addEvents("ADD_TO_CART", "offer", "offer_new", 1, 23 * 60)
    await addEvents("ADD_TO_CART", "offer", "offer_new", 1, 25 * 60)

    const shelf = await trendingShelf(knex)
    expect(itemFor(shelf, "offer_new")!.signal.adds_to_cart_24h).toBe(1)
  })

  it("excludes orders older than 24 hours", async () => {
    await addSale("offer_old", 50, 26 * 60)
    await addSale("offer_new", 1, 60)

    const shelf = await trendingShelf(knex)
    expect(shelf.items.map((i) => i.offer_id)).toEqual(["offer_new"])
    expect(itemFor(shelf, "offer_new")!.signal.units_sold_24h).toBe(1)
  })

  it("the window the shelf reports is the window it counted", async () => {
    const now = new Date("2026-12-25T12:00:00.000Z")
    await addEvents("PRODUCT_VIEW", "offer", "offer_new", 1, 60)
    const shelf = await trendingShelf(knex, { now })
    expect(shelf.window_end).toBe(now.toISOString())
    expect(shelf.window_start).toBe(
      new Date(now.getTime() - 24 * 3600_000).toISOString()
    )
  })

  it("⛔ a CANCELED order is not a sale, on either reader", async () => {
    // A canceled order's rows stay in the table. Counting them puts units on
    // the shelf that nobody bought and nobody kept — "N sold" inflated by the
    // one event that proves the opposite. Both readers share the predicate, so
    // both are asserted: a guard dropped from one and not the other is how the
    // badge and the shelf came to disagree in the first place.
    await addSale("offer_new", 2)
    await addSale("offer_old", 9)
    await client.query(
      `UPDATE "order" SET canceled_at = now()
        WHERE id IN (SELECT oi.order_id FROM order_item oi
                      JOIN order_order_line_item_offer_offer link
                        ON link.order_line_item_id = oi.item_id
                     WHERE link.offer_id = 'offer_old')`
    )

    const until = new Date()
    const since = new Date(until.getTime() - 24 * 3600_000)
    const sales = await salesSince(knex, since, until, 100)

    expect(sales.map((r) => r.offer_id)).toEqual(["offer_new"])
    expect(sales[0].units).toBe(2)
    // Scarcity's reader agrees: zero, not nine.
    expect(await soldSince(knex, "offer_old", since)).toBe(0)

    // And the canceled sale never reaches the shelf.
    const shelf = await trendingShelf(knex)
    expect(itemFor(shelf, "offer_old")).toBeUndefined()
    expect(itemFor(shelf, "offer_new")!.signal.units_sold_24h).toBe(2)
  })

  it("⛔ an amended order counts ONE version, not every version it ever had", async () => {
    // Medusa versions an order's items: an edit leaves the superseded
    // `order_item` rows in place and bumps `order.version`. Joining without
    // `o.version = oi.version` multiplies one sale by its edit history — 2
    // units ordered and later amended to 5 reads as 7 sold.
    await addSale("offer_new", 5)
    await client.query(
      `INSERT INTO order_item (id, item_id, order_id, version, quantity)
       SELECT oi.id || '_v2', oi.item_id, oi.order_id, 2, 9
         FROM order_item oi
         JOIN order_order_line_item_offer_offer link
           ON link.order_line_item_id = oi.item_id
        WHERE link.offer_id = 'offer_new'`
    )
    await client.query(
      `UPDATE "order" o SET version = 2
        WHERE EXISTS (SELECT 1 FROM order_item oi
                       JOIN order_order_line_item_offer_offer link
                         ON link.order_line_item_id = oi.item_id
                      WHERE oi.order_id = o.id AND link.offer_id = 'offer_new')`
    )

    const until = new Date()
    const since = new Date(until.getTime() - 24 * 3600_000)
    const sales = await salesSince(knex, since, until, 100)

    // The live version says 9. Not 14, and not 5.
    expect(sales.find((r) => r.offer_id === "offer_new")!.units).toBe(9)
    expect(sales.find((r) => r.offer_id === "offer_new")!.orders).toBe(1)
    expect(await soldSince(knex, "offer_new", since)).toBe(9)
  })

  it("🔑 the shelf's unit count agrees with scarcity's, so there is one truth", async () => {
    // Two readers of the same orders must never disagree about how many sold.
    await addSale("offer_new", 3)
    await addSale("offer_new", 4)
    const until = new Date()
    const since = new Date(until.getTime() - 24 * 3600_000)

    const [mine] = await salesSince(knex, since, until, 100)
    expect(mine.units).toBe(7)
    expect(mine.units).toBe(await soldSince(knex, "offer_new", since))
  })
})

// ─────────────────────────────────────────────────────────────────────────
describe("⛔ only offers a buyer can actually buy", () => {
  const hidden = [
    ["a suspended seller", { status: "suspended" }],
    ["a terminated seller", { status: "terminated" }],
    ["a seller awaiting approval", { status: "pending_approval" }],
    ["a soft-deleted seller", { deleted_at: new Date() }],
  ] as const

  beforeEach(async () => {
    await enableFlag("trending_shelf")
    await enableFlag("best_deals_shelf")
    await addSeller("sel_ok")
    await addOffer("offer_ok", "sel_ok", "prod_ok")
    await addEvents("PRODUCT_VIEW", "offer", "offer_ok", 1)
  })

  it.each(hidden)("%s never ranks, even as the busiest offer", async (_l, over) => {
    await addSeller("sel_bad", over)
    await addOffer("offer_bad", "sel_bad", "prod_bad")
    // Deliberately far busier than the visible one: if the predicate were
    // missing, this would be the first item on the shelf.
    await addEvents("PRODUCT_VIEW", "offer", "offer_bad", 500)
    await addEvents("ADD_TO_CART", "offer", "offer_bad", 100)
    await addSale("offer_bad", 40)

    const shelf = await trendingShelf(knex)

    expect(shelf.items.map((i) => i.offer_id)).toEqual(["offer_ok"])
    expect(itemFor(shelf, "offer_bad")).toBeUndefined()
  })

  it("a vacation-closed seller's offer never ranks", async () => {
    await addSeller("sel_away", {
      closed_from: new Date(Date.now() - 86400_000),
      closed_to: new Date(Date.now() + 86400_000),
    })
    await addOffer("offer_away", "sel_away", "prod_away")
    await addEvents("ADD_TO_CART", "offer", "offer_away", 80)

    const shelf = await trendingShelf(knex)
    expect(shelf.items.map((i) => i.offer_id)).toEqual(["offer_ok"])
  })

  it("a soft-deleted offer never ranks", async () => {
    await addOffer("offer_gone", "sel_ok", "prod_gone", { deleted: true })
    await addEvents("ADD_TO_CART", "offer", "offer_gone", 80)

    const shelf = await trendingShelf(knex)
    expect(shelf.items.map((i) => i.offer_id)).toEqual(["offer_ok"])
  })

  it("a suspended seller's DEAL never ranks on best-deals either", async () => {
    await addSeller("sel_susp", { status: "suspended" })
    await addOffer("offer_susp", "sel_susp", "prod_susp")
    const base = await addPrice("offer_susp", 2000)
    // A perfectly substantiable 50% drop — and still unspeakable, because the
    // buyer cannot buy it.
    await dropPriceTo(base, 1000)

    const shelf = await bestDealsShelf(knex)
    expect(itemFor(shelf, "offer_susp")).toBeUndefined()
  })

  it("🔑 the predicate is asked about EVERY candidate, not just the first 50", async () => {
    // `visibleOfferIdsByIds` answers at most MAX_OFFERS ids, ordered by id. A
    // ranking pass holding more than that must still be filtered correctly, so
    // the helper is chunked rather than re-written with a bigger limit.
    await addSeller("sel_bulk")
    await addSeller("sel_bulk_bad", { status: "suspended" })
    const ids: string[] = []
    for (let i = 0; i < 120; i++) {
      const id = `offer_bulk_${String(i).padStart(3, "0")}`
      await addOffer(id, i % 2 ? "sel_bulk_bad" : "sel_bulk", `prod_bulk_${i}`)
      ids.push(id)
    }

    const visible = await visibleAmong(knex, ids)

    expect(visible.size).toBe(60)
    expect(visible.has("offer_bulk_118")).toBe(true)
    expect(visible.has("offer_bulk_119")).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────
describe("⛔ best deals: only a substantiated discount ranks", () => {
  beforeEach(async () => {
    await enableFlag("best_deals_shelf")
    await addSeller("sel_deal")
  })

  it("✅ POSITIVE CONTROL — a genuine drop ranks with the REAL percentage", async () => {
    await addOffer("offer_real", "sel_deal", "prod_real")
    // Recorded at ₱2,000, then really dropped to ₱1,500: the reference price is
    // one C-12 observed, so the claim is backed.
    const base = await addPrice("offer_real", 2000)
    await dropPriceTo(base, 1500)

    const shelf = await bestDealsShelf(knex)

    expect(shelf.items.map((i) => i.offer_id)).toEqual(["offer_real"])
    expect(itemFor(shelf, "offer_real")!.discount).toEqual({
      was_minor: 200000,
      now_minor: 150000,
      discount_pct: 25,
      currency_code: "php",
    })
  })

  it("ranks the deeper genuine discount first", async () => {
    await addOffer("offer_25", "sel_deal", "prod_25")
    await addOffer("offer_60", "sel_deal", "prod_60")
    const a = await addPrice("offer_25", 2000)
    await dropPriceTo(a, 1500)
    const b = await addPrice("offer_60", 1000)
    await dropPriceTo(b, 400)

    const shelf = await bestDealsShelf(knex)

    expect(shelf.items.map((i) => i.offer_id)).toEqual(["offer_60", "offer_25"])
    expect(shelf.items.map((i) => i.discount!.discount_pct)).toEqual([60, 25])
  })

  it("⛔ an UNSUBSTANTIATED discount does not rank, and shows no percentage", async () => {
    // The shape this guard exists for: a live sale list halving a base price
    // whose history holds only a BASELINE. It LOOKS like 50% off. Nothing
    // recorded it, so uBid may not say it — and may not say a softer version
    // of it either.
    await addOffer("offer_unsub", "sel_deal", "prod_unsub")
    await addUnrecordedPrice("offer_unsub", 2000)
    await establishBaseline(knex)
    await addList("plist_sale", {
      ends: new Date(Date.now() + 3600_000).toISOString(),
    })
    await addPrice("offer_unsub", 1000, { list: "plist_sale" })

    const shelf = await bestDealsShelf(knex)

    expect(itemFor(shelf, "offer_unsub")).toBeUndefined()
    expect(shelf.items).toEqual([])
    expect(shelf.empty_reason).toMatch(/no substantiated discount/)
    // Not anywhere, in any field, at any precision.
    expect(JSON.stringify(shelf.items)).not.toContain("discount")
  })

  it("⛔ the unsubstantiated offer is ABSENT, not listed beside a real deal", async () => {
    await addOffer("offer_good", "sel_deal", "prod_good")
    const base = await addPrice("offer_good", 2000)
    await dropPriceTo(base, 1500)

    await addOffer("offer_unsub2", "sel_deal", "prod_unsub2")
    await addUnrecordedPrice("offer_unsub2", 4000)
    await establishBaseline(knex)
    await addList("plist_sale2", {
      ends: new Date(Date.now() + 3600_000).toISOString(),
    })
    await addPrice("offer_unsub2", 1000, { list: "plist_sale2" })

    const shelf = await bestDealsShelf(knex)

    expect(shelf.items.map((i) => i.offer_id)).toEqual(["offer_good"])
    for (const item of shelf.items) {
      // Every item that IS here carries a real, substantiated percentage.
      expect(item.discount!.discount_pct).toBeGreaterThan(0)
    }
  })

  it("⛔ a BASELINE alone is never a 'was' price", async () => {
    await addOffer("offer_baseonly", "sel_deal", "prod_baseonly")
    await addUnrecordedPrice("offer_baseonly", 2000)
    await establishBaseline(knex)

    const shelf = await bestDealsShelf(knex)
    expect(shelf.items).toEqual([])
  })

  it("🔑 the percentage is substantiateDiscount's, verbatim — not a second rule", async () => {
    // The guard against this module quietly growing its own discount maths: a
    // seller raised the price and dropped it back, which is exactly the case
    // the Omnibus rule in `referencePriceFor` adjudicates. Whatever that rule
    // decides, the shelf must report — to the centavo and to the point.
    await addOffer("offer_spike", "sel_deal", "prod_spike")
    const p = await addPrice("offer_spike", 1000)
    await dropPriceTo(p, 2000)
    await dropPriceTo(p, 1500)

    const shelf = await bestDealsShelf(knex)
    const expected = await substantiateDiscount(
      knex,
      p,
      150000,
      new Date(Date.now() - 30 * 86400_000)
    )

    expect(itemFor(shelf, "offer_spike")!.discount).toMatchObject({
      was_minor: expected.was_minor,
      now_minor: expected.now_minor,
      discount_pct: expected.discount_pct,
    })
  })

  it("a sub-1% drop is not a sale and does not rank", async () => {
    await addOffer("offer_tiny", "sel_deal", "prod_tiny")
    const p = await addPrice("offer_tiny", 10000)
    await dropPriceTo(p, 9999.5)

    const shelf = await bestDealsShelf(knex)
    expect(itemFor(shelf, "offer_tiny")).toBeUndefined()
  })

  it("carries the activity signal too, so the shelf stays auditable", async () => {
    await addOffer("offer_both", "sel_deal", "prod_both")
    const base = await addPrice("offer_both", 2000)
    await dropPriceTo(base, 1500)
    await addEvents("ADD_TO_CART", "offer", "offer_both", 2)

    const shelf = await bestDealsShelf(knex)
    const item = itemFor(shelf, "offer_both")!
    expect(item.signal.adds_to_cart_24h).toBe(2)
    expect(item.signal.score).toBe(scoreFrom(item.signal, item.signal.weights))
  })

  it("a quiet offer with a real discount still ranks — activity is not a gate", async () => {
    await addOffer("offer_quietdeal", "sel_deal", "prod_quietdeal")
    const base = await addPrice("offer_quietdeal", 2000)
    await dropPriceTo(base, 1000)

    const shelf = await bestDealsShelf(knex)
    const item = itemFor(shelf, "offer_quietdeal")!
    expect(item.discount!.discount_pct).toBe(50)
    expect(item.signal.score).toBe(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────
describe("the reads underneath", () => {
  it("counts events per ref at the grain they were recorded", async () => {
    await addEvents("PRODUCT_VIEW", "product", "prod_m", 3)
    await addEvents("ADD_TO_CART", "product", "prod_m", 2)
    await addEvents("PRODUCT_VIEW", "offer", "offer_m", 1)

    const until = new Date()
    const counts = await eventCountsSince(
      knex,
      new Date(until.getTime() - 24 * 3600_000),
      until,
      100
    )

    expect(counts).toEqual(
      expect.arrayContaining([
        { ref_type: "product", ref_id: "prod_m", views: 3, adds: 2 },
        { ref_type: "offer", ref_id: "offer_m", views: 1, adds: 0 },
      ])
    )
  })

  it("ignores an event whose ref it cannot attribute", async () => {
    await client.query(
      `INSERT INTO ubid_engagement_event (session_ref, type, ref_type, ref_id)
       VALUES ('sess_odd','PRODUCT_VIEW','cart','cart_1')`
    )
    const until = new Date()
    const counts = await eventCountsSince(
      knex,
      new Date(until.getTime() - 24 * 3600_000),
      until,
      100
    )
    expect(counts).toEqual([])
  })

  it("finds only offers whose price was OBSERVED to change", async () => {
    await addSeller("sel_obs")
    await addOffer("offer_obs", "sel_obs", "prod_obs")
    await addOffer("offer_base", "sel_obs", "prod_base")
    const p = await addPrice("offer_obs", 1000)
    await dropPriceTo(p, 900)
    await addUnrecordedPrice("offer_base", 1000)
    await establishBaseline(knex)

    const since = new Date(Date.now() - 30 * 86400_000)
    expect(await offersWithObservedPriceChange(knex, since, 100)).toEqual([
      "offer_obs",
    ])
  })

  it("returns no candidates at all when nothing happened", async () => {
    const until = new Date()
    expect(
      await realActivity(knex, {
        since: new Date(until.getTime() - 24 * 3600_000),
        until,
        weights: DEFAULT_WEIGHTS,
        cap: 100,
      })
    ).toEqual([])
  })
})
