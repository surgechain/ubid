/**
 * Is the ADD_TO_CART writer attached, to a hook that is actually free, and does
 * it write REAL rows rather than merely existing?
 *
 * NOT RUN BY THE AUTHOR — written, not executed. The supervisor runs it.
 *
 * Mutants this file is built to kill:
 *
 *   1. Delete the `updateCartPromotionsWorkflow.hooks.validate(...)` line →
 *      the registration assertions fail. The whole point of this change is
 *      that `recordEvent` had no caller; a test suite that passes with the
 *      registration removed would be measuring nothing, which is how the defect
 *      got here in the first place.
 *   2. Register on `addToCartWorkflow` instead — the obvious seam, and the one
 *      that takes the marketplace's cart down at boot, because
 *      packages/core/src/workflows/cart/hooks already registers both of its
 *      hooks and create-hook.js throws on a second handler. Asserted directly.
 *   3. Trust the hook payload instead of the row: a handler that records "an
 *      add" every time the hook fires would double-count a quantity edit, a
 *      shipping-method change and a second page load. Asserted by firing the
 *      handler repeatedly against an unchanged cart.
 *   4. Let a recording failure escape. The handler is registered on a hook
 *      named `validate`, where a throw fails the cart. Driven with a runner
 *      that throws on every statement.
 *
 * core-flows is mocked down to the objects whose hooks are being counted, so
 * nothing boots. The database is real, because what is being proved about the
 * handler is which rows it writes.
 */

jest.mock("@medusajs/medusa/core-flows", () => ({
  updateCartPromotionsWorkflow: { hooks: { validate: jest.fn() } },
  // Present so the test can assert NOTHING was registered on them.
  addToCartWorkflow: {
    hooks: { validate: jest.fn(), setPricingContext: jest.fn() },
  },
  updateLineItemInCartWorkflow: {
    hooks: { validate: jest.fn(), setPricingContext: jest.fn() },
  },
  refreshCartItemsWorkflow: {
    hooks: {
      setPricingContext: jest.fn(),
      beforeRefreshingPaymentCollection: jest.fn(),
    },
  },
}))

import { Client } from "pg"
import fs from "fs"
import path from "path"
import {
  addToCartWorkflow,
  refreshCartItemsWorkflow,
  updateCartPromotionsWorkflow,
  updateLineItemInCartWorkflow,
} from "@medusajs/medusa/core-flows"

import type { SqlRunner } from "../../../lib/ubid-engagement/types"
import { cartIdFrom, refFor, actorFor } from "../engagement-recording"

// Importing the hook module is what performs the registration. The import IS
// the subject: before this change nothing imported a writer at all.
import "../record-add-to-cart"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_add_to_cart_hook_test_${Date.now()}`
let client: Client

const conn = (database: string) =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })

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

/** A runner where every statement fails. The cart must still work. */
const brokenKnex: SqlRunner = {
  raw: async () => {
    throw new Error("the database is unavailable")
  },
}

/** Only the columns these reads join against. */
const SCHEMA = `
  CREATE TABLE cart (
    id text PRIMARY KEY, customer_id text,
    completed_at timestamptz, deleted_at timestamptz);
  CREATE TABLE cart_line_item (
    id text PRIMARY KEY, cart_id text NOT NULL,
    variant_id text, product_id text, quantity int NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz);
  CREATE TABLE cart_line_item_offer_offer (
    line_item_id text NOT NULL, offer_id text NOT NULL,
    deleted_at timestamptz);`

type Handler = (
  payload: unknown,
  ctx: { container: { resolve: () => SqlRunner } }
) => Promise<unknown>

const registrations = (): jest.Mock =>
  updateCartPromotionsWorkflow.hooks.validate as unknown as jest.Mock

const invokeHandler = (): Handler => registrations().mock.calls[0][0] as Handler

const compensateHandler = (): Handler =>
  registrations().mock.calls[0][1] as Handler

const containerFor = (runner: SqlRunner) => ({ container: { resolve: () => runner } })

const fire = (payload: unknown, runner: SqlRunner = knex) =>
  invokeHandler()(payload, containerFor(runner))

const addCart = (id: string, customer_id: string | null = null) =>
  client.query(`INSERT INTO cart (id, customer_id) VALUES ($1,$2)`, [
    id,
    customer_id,
  ])

const addLine = async (
  id: string,
  cart_id: string,
  over: {
    offer_id?: string | null
    variant_id?: string | null
    product_id?: string | null
    quantity?: number
    created_at?: Date
  } = {}
) => {
  await client.query(
    `INSERT INTO cart_line_item
       (id, cart_id, variant_id, product_id, quantity, created_at)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [
      id,
      cart_id,
      over.variant_id === undefined ? `var_${id}` : over.variant_id,
      over.product_id === undefined ? `prod_${id}` : over.product_id,
      over.quantity ?? 1,
      over.created_at ?? new Date(),
    ]
  )
  const offer_id = over.offer_id === undefined ? `offer_${id}` : over.offer_id
  if (offer_id) {
    await client.query(
      `INSERT INTO cart_line_item_offer_offer (line_item_id, offer_id)
       VALUES ($1,$2)`,
      [id, offer_id]
    )
  }
}

/**
 * Upsert, not update: `trending_shelf`, `best_deals_shelf` and `missions` are
 * seeded by their OWN migrations, which this harness does not apply. An UPDATE
 * here would silently touch zero rows and every "the writer is on" assertion
 * below would pass for the wrong reason.
 */
const enableFlag = (key: string) =>
  client.query(
    `INSERT INTO ubid_engagement_flag (key, enabled, config)
     VALUES ($1, true, '{}'::jsonb)
     ON CONFLICT (key) DO UPDATE SET enabled = true`,
    [key]
  )

/** Every key the gate consults, so "off" means absent or false, never stale. */
const GATE_KEYS = [
  "engagement_events",
  "trending_shelf",
  "best_deals_shelf",
  "missions",
]

interface EventRow {
  customer_id: string | null
  session_ref: string | null
  type: string
  ref_type: string | null
  ref_id: string | null
  metadata: Record<string, unknown>
}

const events = async (): Promise<EventRow[]> => {
  const { rows } = await client.query(
    `SELECT customer_id, session_ref, type, ref_type, ref_id, metadata
       FROM ubid_engagement_event ORDER BY id`
  )
  return rows as EventRow[]
}

beforeAll(async () => {
  const a = conn("postgres")
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()
  client = conn(DB)
  await client.connect()
  await client.query(
    fs.readFileSync(
      path.join(MIGRATIONS, "2026-12-25-ubid-engagement.sql"),
      "utf8"
    )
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
  await client.query(
    `TRUNCATE cart, cart_line_item, cart_line_item_offer_offer, ubid_engagement_event`
  )
  await client.query(`UPDATE ubid_engagement_flag SET enabled = false`)
  await client.query(`DELETE FROM ubid_engagement_flag WHERE key = ANY($1)`, [
    GATE_KEYS,
  ])
  sqlLog = []
})

describe("the writer is registered, and on a hook that is actually free", () => {
  it("🔑 registers exactly one handler on updateCartPromotionsWorkflow.validate", () => {
    expect(registrations()).toHaveBeenCalledTimes(1)
  })

  it("registers a compensation alongside it, not just an invoke", () => {
    expect(typeof compensateHandler()).toBe("function")
  })

  it("⛔ registers NOTHING on addToCartWorkflow — both its hooks are already taken", () => {
    // packages/core/src/workflows/cart/hooks registers validate and
    // setPricingContext. A second handler makes create-hook.js throw
    // "Cannot define multiple hook handlers", at boot, for every cart.
    expect(addToCartWorkflow.hooks.validate).not.toHaveBeenCalled()
    expect(addToCartWorkflow.hooks.setPricingContext).not.toHaveBeenCalled()
  })

  it("⛔ and nothing on updateLineItemInCart or refreshCartItems, for the same reason", () => {
    expect(updateLineItemInCartWorkflow.hooks.validate).not.toHaveBeenCalled()
    expect(
      updateLineItemInCartWorkflow.hooks.setPricingContext
    ).not.toHaveBeenCalled()
    expect(refreshCartItemsWorkflow.hooks.setPricingContext).not.toHaveBeenCalled()
    expect(
      refreshCartItemsWorkflow.hooks.beforeRefreshingPaymentCollection
    ).not.toHaveBeenCalled()
  })
})

describe("the flag gate", () => {
  beforeEach(async () => {
    await addCart("cart_1", "cus_1")
    await addLine("cli_1", "cart_1")
  })

  it("🔑 records nothing while every flag is off", async () => {
    await fire({ cart: { id: "cart_1" } })
    expect(await events()).toEqual([])
  })

  it("🔑 and does not even look at the cart — one flag lookup, nothing else", async () => {
    await fire({ cart: { id: "cart_1" } })
    expect(sqlLog.join("\n")).not.toMatch(/cart_line_item/)
    expect(sqlLog).toHaveLength(1)
    expect(sqlLog[0]).toMatch(/ubid_engagement_flag/)
  })

  it("a reader surface being on is enough to switch the writer on", async () => {
    // The fallback that stops this shipping dead: there is no
    // `engagement_events` row to enable, so gating only on it would leave the
    // trending shelf permanently empty with no way for an operator to fix it.
    await enableFlag("trending_shelf")
    await fire({ cart: { id: "cart_1" } })
    expect(await events()).toHaveLength(1)
  })

  it("missions alone is also enough", async () => {
    await enableFlag("missions")
    await fire({ cart: { id: "cart_1" } })
    expect(await events()).toHaveLength(1)
  })
})

describe("what it records, from the row rather than the request", () => {
  beforeEach(async () => {
    await enableFlag("trending_shelf")
  })

  it("🔑 records a real add against the signed-in customer, at offer grain", async () => {
    await addCart("cart_1", "cus_1")
    await addLine("cli_1", "cart_1", { offer_id: "offer_a", quantity: 3 })

    await fire({ cart: { id: "cart_1" } })

    const [row] = await events()
    expect(row.type).toBe("ADD_TO_CART")
    expect(row.customer_id).toBe("cus_1")
    expect(row.session_ref).toBeNull()
    expect(row.ref_type).toBe("offer")
    expect(row.ref_id).toBe("offer_a")
    expect(row.metadata.line_item_id).toBe("cli_1")
    expect(row.metadata.cart_id).toBe("cart_1")
    expect(row.metadata.quantity).toBe(3)
    expect(row.metadata.source).toBe("cart_line_item")
  })

  it("attributes an anonymous cart to the cart id as its session reference", async () => {
    await addCart("cart_anon", null)
    await addLine("cli_1", "cart_anon")

    await fire({ cart: { id: "cart_anon" } })

    const [row] = await events()
    expect(row.customer_id).toBeNull()
    // Server-minted and unforgeable into someone else's, and distinguishable
    // from a storefront `ubsess_` reference by its prefix.
    expect(row.session_ref).toBe("cart_anon")
  })

  it("🔑 is idempotent: firing again on an unchanged cart records nothing more", async () => {
    // The mutant this kills: recording "an add" because the hook fired. The
    // hook also fires on a quantity edit, a shipping-method change and a
    // promo-code change, none of which added anything.
    await addCart("cart_1", "cus_1")
    await addLine("cli_1", "cart_1")

    await fire({ cart: { id: "cart_1" } })
    await fire({ cart: { id: "cart_1" } })
    await fire({ cart: { id: "cart_1" } })

    expect(await events()).toHaveLength(1)
  })

  it("records the NEW line only when one is added to a cart it already counted", async () => {
    await addCart("cart_1", "cus_1")
    await addLine("cli_1", "cart_1", { offer_id: "offer_a" })
    await fire({ cart: { id: "cart_1" } })

    await addLine("cli_2", "cart_1", { offer_id: "offer_b" })
    await fire({ cart: { id: "cart_1" } })

    const rows = await events()
    expect(rows.map((r) => r.ref_id)).toEqual(["offer_a", "offer_b"])
  })

  it("records every line of a cart created WITH items in one pass", async () => {
    // createCartWorkflow runs updateCartPromotionsWorkflow after createCartsStep.
    await addCart("cart_1", "cus_1")
    await addLine("cli_1", "cart_1", { offer_id: "offer_a" })
    await addLine("cli_2", "cart_1", { offer_id: "offer_b" })

    await fire({ cart: { id: "cart_1" } })

    expect(await events()).toHaveLength(2)
  })

  it("falls back to variant grain, then product grain, when the offer link is absent", async () => {
    await addCart("cart_1", "cus_1")
    await addLine("cli_v", "cart_1", { offer_id: null, variant_id: "var_x" })
    await addLine("cli_p", "cart_1", {
      offer_id: null,
      variant_id: null,
      product_id: "prod_y",
    })

    await fire({ cart: { id: "cart_1" } })

    const rows = await events()
    expect(rows.map((r) => [r.ref_type, r.ref_id])).toEqual([
      ["variant", "var_x"],
      ["product", "prod_y"],
    ])
  })

  it("⛔ skips a line it cannot attribute rather than guessing a ref", async () => {
    await addCart("cart_1", "cus_1")
    await addLine("cli_1", "cart_1", {
      offer_id: null,
      variant_id: null,
      product_id: null,
    })

    await fire({ cart: { id: "cart_1" } })

    expect(await events()).toEqual([])
  })

  it("ignores a soft-deleted line and a soft-deleted cart", async () => {
    await addCart("cart_1", "cus_1")
    await addLine("cli_1", "cart_1")
    await client.query(
      `UPDATE cart_line_item SET deleted_at = now() WHERE id = 'cli_1'`
    )
    await addCart("cart_2", "cus_2")
    await addLine("cli_2", "cart_2")
    await client.query(`UPDATE cart SET deleted_at = now() WHERE id = 'cart_2'`)

    await fire({ cart: { id: "cart_1" } })
    await fire({ cart: { id: "cart_2" } })

    expect(await events()).toEqual([])
  })

  it("ignores a completed cart — that is an order, not an add", async () => {
    await addCart("cart_1", "cus_1")
    await addLine("cli_1", "cart_1")
    await client.query(
      `UPDATE cart SET completed_at = now() WHERE id = 'cart_1'`
    )

    await fire({ cart: { id: "cart_1" } })

    expect(await events()).toEqual([])
  })

  it("does not back-fill a line that is older than the attribution window", async () => {
    // Real data only: an add nobody observed at the time is a gap, not a row
    // to be invented later.
    await addCart("cart_1", "cus_1")
    await addLine("cli_old", "cart_1", {
      created_at: new Date(Date.now() - 24 * 3600_000),
    })

    await fire({ cart: { id: "cart_1" } })

    expect(await events()).toEqual([])
  })

  it("only touches the cart it was given", async () => {
    await addCart("cart_1", "cus_1")
    await addLine("cli_1", "cart_1", { offer_id: "offer_a" })
    await addCart("cart_2", "cus_2")
    await addLine("cli_2", "cart_2", { offer_id: "offer_b" })

    await fire({ cart: { id: "cart_1" } })

    const rows = await events()
    expect(rows).toHaveLength(1)
    expect(rows[0].ref_id).toBe("offer_a")
  })
})

describe("the cart id is read out of either payload shape", () => {
  beforeEach(async () => {
    await enableFlag("trending_shelf")
    await addCart("cart_1", "cus_1")
    await addLine("cli_1", "cart_1")
  })

  it("reads `{ cart: { id } }` — the shape the hook is handed", async () => {
    await fire({ cart: { id: "cart_1" } })
    expect(await events()).toHaveLength(1)
  })

  it("falls back to `{ input: { cart_id } }`", async () => {
    await fire({ input: { cart_id: "cart_1" } })
    expect(await events()).toHaveLength(1)
  })

  it("records nothing, and queries nothing, when no cart id is readable", async () => {
    await fire({ input: {} })
    expect(await events()).toEqual([])
    expect(sqlLog).toHaveLength(0)
  })

  it("the reader itself is total", () => {
    expect(cartIdFrom(null)).toBeNull()
    expect(cartIdFrom({})).toBeNull()
    expect(cartIdFrom({ cart: { id: "  " } })).toBeNull()
    expect(cartIdFrom({ cart: { id: "cart_x" } })).toBe("cart_x")
    expect(cartIdFrom({ input: { cart: { id: "cart_y" } } })).toBe("cart_y")
  })
})

describe("🔑 recording can never break a cart", () => {
  it("resolves when every statement fails", async () => {
    await expect(fire({ cart: { id: "cart_1" } }, brokenKnex)).resolves.toBeUndefined()
  })

  it("resolves when the container cannot resolve a connection at all", async () => {
    const handler = invokeHandler()
    await expect(
      handler(
        { cart: { id: "cart_1" } },
        {
          container: {
            resolve: () => {
              throw new Error("no pg connection registered")
            },
          },
        }
      )
    ).resolves.toBeUndefined()
  })

  it("resolves on a payload that is not an object", async () => {
    await expect(fire("nonsense")).resolves.toBeUndefined()
    await expect(fire(undefined)).resolves.toBeUndefined()
  })

  it("resolves when the event insert itself is refused", async () => {
    await enableFlag("trending_shelf")
    await addCart("cart_1", "cus_1")
    await addLine("cli_1", "cart_1")
    const refusing: SqlRunner = {
      raw: async (sql, binds) => {
        if (/INSERT INTO ubid_engagement_event/.test(sql)) {
          throw new Error("insert refused")
        }
        return knex.raw(sql, binds)
      },
    }
    await expect(fire({ cart: { id: "cart_1" } }, refusing)).resolves.toBeUndefined()
    expect(await events()).toEqual([])
  })
})

describe("the compensation undoes a rolled-back add", () => {
  beforeEach(async () => {
    await enableFlag("trending_shelf")
    await addCart("cart_1", "cus_1")
    await addLine("cli_1", "cart_1", { offer_id: "offer_a" })
    await addLine("cli_2", "cart_1", { offer_id: "offer_b" })
  })

  it("🔑 returns the line items it wrote, so the workflow can undo them", async () => {
    const result = (await fire({ cart: { id: "cart_1" } })) as
      | { compensateInput?: { line_item_ids?: string[] } }
      | undefined
    expect(result?.compensateInput?.line_item_ids).toEqual(["cli_1", "cli_2"])
  })

  it("deletes exactly those events, leaving an unrelated one standing", async () => {
    await addCart("cart_2", "cus_2")
    await addLine("cli_other", "cart_2", { offer_id: "offer_c" })
    await fire({ cart: { id: "cart_1" } })
    await fire({ cart: { id: "cart_2" } })
    expect(await events()).toHaveLength(3)

    await compensateHandler()(
      { line_item_ids: ["cli_1", "cli_2"] },
      containerFor(knex)
    )

    const rows = await events()
    expect(rows.map((r) => r.ref_id)).toEqual(["offer_c"])
  })

  it("does nothing, and never throws, with nothing to undo", async () => {
    await fire({ cart: { id: "cart_1" } })
    await expect(
      compensateHandler()(undefined, containerFor(knex))
    ).resolves.toBeUndefined()
    await expect(
      compensateHandler()({ line_item_ids: [] }, containerFor(knex))
    ).resolves.toBeUndefined()
    await expect(
      compensateHandler()({ line_item_ids: ["cli_1"] }, containerFor(brokenKnex))
    ).resolves.toBeUndefined()
    expect(await events()).toHaveLength(2)
  })
})

describe("the grain and actor readers", () => {
  const base = {
    line_item_id: "cli_1",
    cart_id: "cart_1",
    customer_id: null,
    offer_id: null,
    variant_id: null,
    product_id: null,
    quantity: 1,
  }

  it("prefers the offer, the thing a buyer can actually buy", () => {
    expect(
      refFor({ ...base, offer_id: "o", variant_id: "v", product_id: "p" })
    ).toEqual({ ref_type: "offer", ref_id: "o" })
  })

  it("refuses to invent a ref", () => {
    expect(refFor(base)).toBeNull()
  })

  it("refuses an actor with neither a customer nor a cart", () => {
    expect(actorFor({ ...base, cart_id: "" })).toBeNull()
  })
})
