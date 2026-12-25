/**
 * GET /store/ubid/scarcity, against a real PostgreSQL.
 *
 * The claims under test are the ones that make the badge trustworthy rather
 * than decorative: a switched-off feature reads nothing, an unknown stock level
 * renders as nothing, a real count is returned exactly as it stands, an
 * invisible seller never reaches the surface, and a partial answer says so.
 *
 * The route is driven directly with a container stub, so none of this needs
 * Medusa booted — the thing being proved is SQL and policy, not HTTP wiring.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { GET } from "../route"
import { MAX_OFFERS } from "../../../../../lib/ubid-merchandising/visible-offers"
import type { SqlRunner } from "../../../../../lib/ubid-engagement/types"

const MIGRATIONS = path.join(__dirname, "../../../../../../../../ops/migrations")
const DB = `ubid_scarcity_route_test_${Date.now()}`
let client: Client

const conn = (database: string) =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })

/** Every statement the route itself issues, so "no query ran" is checkable. */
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

/** A runner whose read of one table fails, to prove the route fails closed. */
const breakingOn = (fragment: string): SqlRunner => ({
  raw: async (sql: string, binds: Record<string, unknown> = {}) => {
    if (sql.includes(fragment)) {
      throw new Error(`relation referenced by "${fragment}" is unavailable`)
    }
    return knex.raw(sql, binds)
  },
})

/**
 * Only the columns these reads actually join against — the same approach the
 * Phase 0 harness takes, so the schema under test stays legible.
 */
const SCHEMA = `
  CREATE TABLE seller (
    id text PRIMARY KEY, status text NOT NULL,
    closed_from timestamptz, closed_to timestamptz, deleted_at timestamptz);
  CREATE TABLE offer (
    id text PRIMARY KEY, seller_id text NOT NULL, product_id text,
    variant_id text, deleted_at timestamptz);
  CREATE TABLE offer_inventory_item (
    offer_id text NOT NULL, inventory_item_id text NOT NULL, deleted_at timestamptz);
  CREATE TABLE inventory_level (
    inventory_item_id text NOT NULL, stocked_quantity int NOT NULL DEFAULT 0,
    reserved_quantity int NOT NULL DEFAULT 0, deleted_at timestamptz);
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
  CREATE TABLE cart (
    id text PRIMARY KEY, updated_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz, deleted_at timestamptz);
  CREATE TABLE cart_line_item (
    id text PRIMARY KEY, cart_id text NOT NULL, deleted_at timestamptz);
  CREATE TABLE cart_line_item_offer_offer (
    offer_id text NOT NULL, line_item_id text NOT NULL, deleted_at timestamptz);`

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
  deleted = false
) =>
  client.query(
    `INSERT INTO offer (id, seller_id, product_id, variant_id, deleted_at)
     VALUES ($1,$2,$3,$4,$5)`,
    [id, seller_id, product_id, `var_${id}`, deleted ? new Date() : null]
  )

const setStock = async (offer_id: string, stocked: number, reserved = 0) => {
  const item = `inv_${offer_id}`
  await client.query(
    `INSERT INTO offer_inventory_item (offer_id, inventory_item_id) VALUES ($1,$2)`,
    [offer_id, item]
  )
  await client.query(
    `INSERT INTO inventory_level (inventory_item_id, stocked_quantity, reserved_quantity)
     VALUES ($1,$2,$3)`,
    [item, stocked, reserved]
  )
}

const addSale = async (offer_id: string, quantity: number, ago_hours: number) => {
  const suffix = `${offer_id}_${ago_hours}_${quantity}_${Math.random().toString(36).slice(2, 8)}`
  await client.query(`INSERT INTO "order" (id, created_at) VALUES ($1,$2)`, [
    `ord_${suffix}`,
    new Date(Date.now() - ago_hours * 3600_000),
  ])
  // Live schema: the quantity and the order link live on order_item, and the
  // link column is order_line_item_id. The earlier harness invented both and
  // so never executed the real query.
  await client.query(
    `INSERT INTO order_line_item (id) VALUES ($1)`, [`oli_${suffix}`]
  )
  await client.query(
    `INSERT INTO order_item (id, item_id, order_id, quantity) VALUES ($1,$2,$3,$4)`,
    [`oi_${suffix}`, `oli_${suffix}`, `ord_${suffix}`, quantity]
  )
  await client.query(
    `INSERT INTO order_order_line_item_offer_offer (offer_id, order_line_item_id) VALUES ($1,$2)`,
    [offer_id, `oli_${suffix}`]
  )
}

let cartSeq = 0

const addCartHolding = async (offer_id: string, n: number) => {
  for (let i = 0; i < n; i++) {
    const suffix = `${offer_id}_${cartSeq++}`
    await client.query(`INSERT INTO cart (id) VALUES ($1)`, [`cart_${suffix}`])
    await client.query(
      `INSERT INTO cart_line_item (id, cart_id) VALUES ($1,$2)`,
      [`cli_${suffix}`, `cart_${suffix}`]
    )
    await client.query(
      `INSERT INTO cart_line_item_offer_offer (offer_id, line_item_id) VALUES ($1,$2)`,
      [offer_id, `cli_${suffix}`]
    )
  }
}

const enableFlag = (key: string, config: Record<string, number> = {}) =>
  client.query(
    `UPDATE ubid_engagement_flag SET enabled = true,
       config = config || $2::jsonb WHERE key = $1`,
    [key, JSON.stringify(config)]
  )

interface Badge {
  offer_id: string
  variant_id: string | null
  low_stock: number | null
  sold_24h: number | null
  carts_now: number | null
}

interface Body {
  server_now?: string
  badges?: Badge[]
  truncated?: boolean
  next_cursor?: string | null
  message?: string
}

interface Captured {
  statusCode: number
  body: Body
}

const call = async (
  query: Record<string, unknown>,
  runner: SqlRunner = knex
): Promise<Captured> => {
  const captured: Captured = { statusCode: 200, body: {} }
  const res = {
    status(code: number) {
      captured.statusCode = code
      return this
    },
    json(payload: Body) {
      captured.body = payload
      return this
    },
  }
  const logger = {
    error: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
  }
  const req = {
    query,
    scope: {
      resolve: (key: string) =>
        key === ContainerRegistrationKeys.LOGGER ? logger : runner,
    },
  }
  await GET(req as unknown as MedusaRequest, res as unknown as MedusaResponse)
  return captured
}

const badgeFor = (body: Body, offer_id: string): Badge | undefined =>
  body.badges?.find((b) => b.offer_id === offer_id)

beforeAll(async () => {
  const a = conn("postgres")
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()
  client = conn(DB)
  await client.connect()
  await client.query(
    fs.readFileSync(path.join(MIGRATIONS, "2026-12-25-ubid-engagement.sql"), "utf8")
  )
  await client.query(SCHEMA)
}, 60000)

afterAll(async () => {
  if (client) await client.end()
  const a = conn("postgres")
  await a.connect()
  await a.query(`DROP DATABASE IF EXISTS "${DB}"`)
  await a.end()
}, 60000)

beforeEach(async () => {
  await client.query(`TRUNCATE seller, offer, offer_inventory_item, inventory_level,
    "order", order_line_item, order_order_line_item_offer_offer,
    cart, cart_line_item, cart_line_item_offer_offer`)
  await client.query(`UPDATE ubid_engagement_flag SET enabled = false`)
  sqlLog = []
})

it("🔑 the harness mirrors the LIVE schema, not an invented one", async () => {
  // Four features shipped dead today because a harness invented tables that do
  // not exist. If this ever passes against the old shape, the suite is lying.
  const { rows } = await client.query(
    `SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_name = 'order_order_line_item_offer_offer'
        AND column_name = 'order_line_item_id'`
  )
  expect(rows[0].n).toBe(1)
  const bad = await client.query(
    `SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_name = 'order_line_item' AND column_name IN ('order_id','quantity')`
  )
  expect(bad.rows[0].n).toBe(0)
})

describe("flags off means no UI and no query", () => {
  beforeEach(async () => {
    await addSeller("sel_1")
    await addOffer("offer_1", "sel_1", "prod_1")
    await setStock("offer_1", 2)
  })

  it("🔑 returns nothing at all when both flags are off", async () => {
    const { statusCode, body } = await call({ offer_id: "offer_1" })
    expect(statusCode).toBe(200)
    expect(body.badges).toEqual([])
    expect(body.truncated).toBe(false)
    expect(body.next_cursor).toBeNull()
  })

  it("🔑 and reads NO scarcity data — stock sits at 2 and is never looked at", async () => {
    await call({ offer_id: "offer_1" })
    const touched = sqlLog.join("\n")
    expect(touched).not.toMatch(/inventory_level/)
    expect(touched).not.toMatch(/order_line_item/)
    expect(touched).not.toMatch(/cart_line_item/)
    // Not even the visibility fan-out: the gate comes before the offer table.
    expect(touched).not.toMatch(/FROM offer/)
    // Two primary-key flag lookups, and nothing else.
    expect(sqlLog).toHaveLength(2)
    expect(sqlLog.every((s) => s.includes("ubid_engagement_flag"))).toBe(true)
  })

  it("one flag on is enough to read — social proof alone still answers", async () => {
    await enableFlag("social_proof")
    const { body } = await call({ offer_id: "offer_1" })
    expect(body.badges).toHaveLength(1)
    // Low stock is real and under threshold, but ITS flag is off.
    expect(badgeFor(body, "offer_1")?.low_stock).toBeNull()
  })
})

describe("🔒 real numbers only", () => {
  beforeEach(async () => {
    await addSeller("sel_1")
    await addOffer("offer_1", "sel_1", "prod_1")
    await enableFlag("low_stock_badge")
    await enableFlag("social_proof")
  })

  it("✅ POSITIVE CONTROL: a genuinely low-stock offer returns the real number", async () => {
    await setStock("offer_1", 3)
    const { body } = await call({ offer_id: "offer_1" })
    const badge = badgeFor(body, "offer_1")
    expect(badge?.low_stock).toBe(3)
    expect(badge?.variant_id).toBe("var_offer_1")
  })

  it("the number is the stock itself — reserved units are not sellable", async () => {
    await setStock("offer_1", 10, 8)
    expect(badgeFor((await call({ offer_id: "offer_1" })).body, "offer_1")?.low_stock).toBe(2)
  })

  it("at the threshold it shows, above it there is nothing to say", async () => {
    await setStock("offer_1", 5)
    expect(badgeFor((await call({ offer_id: "offer_1" })).body, "offer_1")?.low_stock).toBe(5)
    await client.query(`UPDATE inventory_level SET stocked_quantity = 6`)
    expect(badgeFor((await call({ offer_id: "offer_1" })).body, "offer_1")?.low_stock).toBeNull()
  })

  it("🔑 a product with no sales and UNKNOWN stock answers all-null", async () => {
    const { body } = await call({ product_id: "prod_1" })
    expect(body.badges).toHaveLength(1)
    expect(badgeFor(body, "offer_1")).toEqual({
      offer_id: "offer_1",
      variant_id: "var_offer_1",
      low_stock: null,
      sold_24h: null,
      carts_now: null,
    })
  })

  it("🔑 zero stock is not 'only 0 left'", async () => {
    await setStock("offer_1", 0)
    expect(badgeFor((await call({ offer_id: "offer_1" })).body, "offer_1")?.low_stock).toBeNull()
  })

  it("counts real sales inside the window and nothing outside it", async () => {
    await addSale("offer_1", 2, 1)
    await addSale("offer_1", 2, 5)
    await addSale("offer_1", 50, 30)
    const badge = badgeFor((await call({ offer_id: "offer_1" })).body, "offer_1")
    // Exactly the four units ordered in the last 24h. No padding, no rounding.
    expect(badge?.sold_24h).toBe(4)
  })

  it("suppresses a true count below the minimum rather than inflating it", async () => {
    await addSale("offer_1", 2, 1)
    await addCartHolding("offer_1", 2)
    const low = badgeFor((await call({ offer_id: "offer_1" })).body, "offer_1")
    expect(low?.sold_24h).toBeNull()
    expect(low?.carts_now).toBeNull()

    await addCartHolding("offer_1", 1)
    const ok = badgeFor((await call({ offer_id: "offer_1" })).body, "offer_1")
    expect(ok?.carts_now).toBe(3)
  })
})

describe("🔒 an invisible seller never reaches the surface", () => {
  beforeEach(async () => {
    await enableFlag("low_stock_badge")
  })

  const stockedOffer = async (
    offer: string,
    seller: string,
    over: Record<string, unknown> = {}
  ) => {
    await addSeller(seller, over)
    await addOffer(offer, seller, "prod_shared")
    await setStock(offer, 2)
  }

  it("a SUSPENDED seller's low stock is not returned, by id or by product", async () => {
    await stockedOffer("offer_bad", "sel_susp", { status: "suspended" })
    expect((await call({ offer_id: "offer_bad" })).body.badges).toEqual([])
    expect((await call({ product_id: "prod_shared" })).body.badges).toEqual([])
  })

  it("a seller CLOSED for a vacation window is not returned either", async () => {
    await stockedOffer("offer_shut", "sel_shut", {
      closed_from: new Date(Date.now() - 86400_000),
      closed_to: new Date(Date.now() + 86400_000),
    })
    expect((await call({ offer_id: "offer_shut" })).body.badges).toEqual([])
  })

  it("a soft-deleted offer carries no badge even with live inventory", async () => {
    await addSeller("sel_1")
    await addOffer("offer_gone", "sel_1", "prod_shared", true)
    await setStock("offer_gone", 2)
    expect((await call({ offer_id: "offer_gone" })).body.badges).toEqual([])
  })

  it("the visible neighbour on the same product still answers", async () => {
    await stockedOffer("offer_bad", "sel_susp", { status: "suspended" })
    await stockedOffer("offer_ok", "sel_open")
    const { body } = await call({ product_id: "prod_shared" })
    expect(body.badges?.map((b) => b.offer_id)).toEqual(["offer_ok"])
    expect(badgeFor(body, "offer_ok")?.low_stock).toBe(2)
  })
})

describe("a partial answer says so", () => {
  const offerId = (n: number) => `offer_${String(n).padStart(4, "0")}`

  it("🔑 refuses a batch over the cap instead of quietly trimming it", async () => {
    const ids = Array.from({ length: MAX_OFFERS + 1 }, (_v, i) => offerId(i + 1))
    const { statusCode, body } = await call({ offer_id: ids.join(",") })
    expect(statusCode).toBe(400)
    expect(body.message).toContain(String(MAX_OFFERS))
    expect(body.badges).toBeUndefined()
    // A refusal must cost nothing: no flag read, no scarcity read.
    expect(sqlLog).toEqual([])
  })

  it("🔑 a product fan-out past the cap reports TRUNCATED with a cursor", async () => {
    await enableFlag("low_stock_badge")
    await addSeller("sel_1")
    for (let i = 1; i <= MAX_OFFERS + 3; i++) {
      await addOffer(offerId(i), "sel_1", "prod_big")
    }

    const first = await call({ product_id: "prod_big" })
    expect(first.body.badges).toHaveLength(MAX_OFFERS)
    expect(first.body.truncated).toBe(true)
    expect(first.body.next_cursor).toBe(offerId(MAX_OFFERS))

    const rest = await call({
      product_id: "prod_big",
      after: first.body.next_cursor,
    })
    expect(rest.body.badges?.map((b) => b.offer_id)).toEqual([
      offerId(MAX_OFFERS + 1),
      offerId(MAX_OFFERS + 2),
      offerId(MAX_OFFERS + 3),
    ])
    expect(rest.body.truncated).toBe(false)
    expect(rest.body.next_cursor).toBeNull()
  }, 120000)
})

describe("the request has to say what it is asking about", () => {
  it("refuses neither offer_id nor product_id", async () => {
    expect((await call({})).statusCode).toBe(400)
  })

  it("refuses both at once", async () => {
    const { statusCode, body } = await call({
      offer_id: "offer_1",
      product_id: "prod_1",
    })
    expect(statusCode).toBe(400)
    expect(body.message).toContain("not both")
  })
})

describe("🔒 a failed read shows nothing, never a wrong number", () => {
  beforeEach(async () => {
    await addSeller("sel_1")
    await addOffer("offer_1", "sel_1", "prod_1")
    await setStock("offer_1", 2)
    await enableFlag("low_stock_badge")
    await enableFlag("social_proof")
  })

  it("a broken visibility read answers with no badges rather than failing open", async () => {
    const { statusCode, body } = await call(
      { offer_id: "offer_1" },
      breakingOn("FROM offer o")
    )
    expect(statusCode).toBe(200)
    expect(body.badges).toEqual([])
  })

  it("🔑 a broken inventory read drops the stock badge and keeps the honest ones", async () => {
    await addSale("offer_1", 4, 1)
    const { body } = await call(
      { offer_id: "offer_1" },
      breakingOn("inventory_level")
    )
    const badge = badgeFor(body, "offer_1")
    // Stock is really 2 — under the threshold — but it could not be read, so
    // the surface is told nothing rather than a number it cannot stand behind.
    expect(badge?.low_stock).toBeNull()
    expect(badge?.sold_24h).toBe(4)
  })

  it("a missing flag table switches the feature off", async () => {
    const { body } = await call(
      { offer_id: "offer_1" },
      breakingOn("ubid_engagement_flag")
    )
    expect(body.badges).toEqual([])
  })
})
