/**
 * Phase 1 · cart nudges, against a real database.
 *
 * The claim under test is a negative one: the reader cannot say anything about
 * a cart that the rows do not already say. A price drop it cannot substantiate,
 * a stock level it cannot establish, and a flag that is off all produce
 * silence — and the positive controls prove the silence is not simply the
 * reader never working.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { cartNudgesFor, quotedPriceWasRecorded } from "../cart-nudges"
import type { CartNudge, PriceDroppedNudge, PriceIncreasedNudge, LowStockNudge } from "../cart-nudges"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_cartnudge_test_${Date.now()}`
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

/** Only the columns these reads touch, of the real Medusa/Mercur tables. */
const SCHEMA = `
  CREATE TABLE price (
    id text PRIMARY KEY,
    title text,
    price_set_id text,
    currency_code text NOT NULL,
    amount numeric,
    raw_amount jsonb,
    min_quantity numeric,
    max_quantity numeric,
    rules_count integer DEFAULT 0,
    price_list_id text,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now(),
    deleted_at timestamptz
  );
  CREATE TABLE price_rule (
    id text PRIMARY KEY,
    price_id text NOT NULL,
    attribute text NOT NULL,
    value text NOT NULL,
    operator text DEFAULT 'eq',
    priority integer DEFAULT 0,
    deleted_at timestamptz
  );
  CREATE TABLE price_list (
    id text PRIMARY KEY,
    title text,
    description text,
    type text DEFAULT 'sale',
    status text NOT NULL DEFAULT 'draft',
    starts_at timestamptz,
    ends_at timestamptz,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now(),
    deleted_at timestamptz
  );
  CREATE TABLE price_list_rule (
    id text PRIMARY KEY,
    price_list_id text NOT NULL,
    deleted_at timestamptz
  );
  CREATE TABLE cart (
    id text PRIMARY KEY,
    currency_code text NOT NULL,
    completed_at timestamptz,
    deleted_at timestamptz
  );
  CREATE TABLE cart_line_item (
    id text PRIMARY KEY,
    cart_id text NOT NULL,
    title text,
    quantity integer NOT NULL DEFAULT 1,
    variant_id text,
    unit_price numeric,
    is_tax_inclusive boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz
  );
  CREATE TABLE cart_line_item_offer_offer (
    id text PRIMARY KEY,
    line_item_id text NOT NULL,
    offer_id text NOT NULL,
    deleted_at timestamptz
  );
  CREATE TABLE offer_inventory_item (
    id text PRIMARY KEY,
    offer_id text NOT NULL,
    inventory_item_id text NOT NULL,
    deleted_at timestamptz
  );
  CREATE TABLE inventory_level (
    id text PRIMARY KEY,
    inventory_item_id text NOT NULL,
    stocked_quantity numeric NOT NULL DEFAULT 0,
    reserved_quantity numeric NOT NULL DEFAULT 0,
    deleted_at timestamptz
  );`

const CURRENCY = "php"
const SET = "pset_cart"

let seq = 0
const id = (prefix: string) => `${prefix}_${++seq}`

/** A base price for an offer, recorded by the C-12 trigger like any other. */
const basePrice = async (offer_id: string, major: number): Promise<string> => {
  const price_id = id("price")
  await client.query(
    `INSERT INTO price (id, price_set_id, currency_code, amount, rules_count)
     VALUES ($1, $2, $3, $4, 1)`,
    [price_id, SET, CURRENCY, major]
  )
  await client.query(
    `INSERT INTO price_rule (id, price_id, attribute, value) VALUES ($1, $2, 'offer_id', $3)`,
    [id("prule"), price_id, offer_id]
  )
  return price_id
}

/** A live, public, rule-free sale list — the shape `effectivePriceFor` accepts. */
const livePromo = async (offer_id: string, major: number): Promise<string> => {
  const list_id = id("plist")
  const price_id = id("price")
  await client.query(
    `INSERT INTO price_list (id, status, starts_at, ends_at)
     VALUES ($1, 'active', now() - interval '1 hour', now() + interval '1 day')`,
    [list_id]
  )
  await client.query(
    `INSERT INTO price (id, price_set_id, currency_code, amount, rules_count, price_list_id)
     VALUES ($1, $2, $3, $4, 1, $5)`,
    [price_id, SET, CURRENCY, major, list_id]
  )
  await client.query(
    `INSERT INTO price_rule (id, price_id, attribute, value) VALUES ($1, $2, 'offer_id', $3)`,
    [id("prule"), price_id, offer_id]
  )
  return price_id
}

const cartWith = async (
  lines: Array<{
    offer_id?: string
    unit_price: number
    quantity?: number
    title?: string
    variant_id?: string
    tax_inclusive?: boolean
  }>
): Promise<string> => {
  const cart_id = id("cart")
  await client.query(`INSERT INTO cart (id, currency_code) VALUES ($1, $2)`, [cart_id, CURRENCY])
  for (const line of lines) {
    const line_id = id("cli")
    await client.query(
      `INSERT INTO cart_line_item
         (id, cart_id, title, quantity, variant_id, unit_price, is_tax_inclusive)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        line_id,
        cart_id,
        line.title ?? "A thing",
        line.quantity ?? 1,
        line.variant_id ?? "variant_x",
        line.unit_price,
        line.tax_inclusive === true,
      ]
    )
    if (line.offer_id) {
      await client.query(
        `INSERT INTO cart_line_item_offer_offer (id, line_item_id, offer_id)
         VALUES ($1, $2, $3)`,
        [id("clink"), line_id, line.offer_id]
      )
    }
  }
  return cart_id
}

const stock = async (offer_id: string, stocked: number, reserved = 0) => {
  const item = id("iitem")
  await client.query(
    `INSERT INTO offer_inventory_item (id, offer_id, inventory_item_id) VALUES ($1, $2, $3)`,
    [id("oii"), offer_id, item]
  )
  await client.query(
    `INSERT INTO inventory_level (id, inventory_item_id, stocked_quantity, reserved_quantity)
     VALUES ($1, $2, $3, $4)`,
    [id("ilevel"), item, stocked, reserved]
  )
}

const withoutRecorder = async (fn: () => Promise<void>) => {
  await client.query(`ALTER TABLE price DISABLE TRIGGER ubid_price_recorder_ins`)
  await client.query(`ALTER TABLE price DISABLE TRIGGER ubid_price_recorder_upd`)
  try {
    await fn()
  } finally {
    await client.query(`ALTER TABLE price ENABLE TRIGGER ubid_price_recorder_ins`)
    await client.query(`ALTER TABLE price ENABLE TRIGGER ubid_price_recorder_upd`)
  }
}

/** A BASELINE row: where recording began, and never a "was". */
const baselineRow = (price_id: string, minor: number) =>
  client.query(
    `INSERT INTO ubid_price_history
       (price_id, price_set_id, currency_code, amount_minor, change_type, observed_at)
     VALUES ($1, $2, $3, $4, 'BASELINE', now() - interval '10 days')`,
    [price_id, SET, CURRENCY, minor]
  )

const enableFlag = (key: string, config: Record<string, unknown> = {}) =>
  client.query(
    `UPDATE ubid_engagement_flag SET enabled = true, config = $2 WHERE key = $1`,
    [key, JSON.stringify(config)]
  )

const kinds = (nudges: CartNudge[]) => nudges.map((n) => n.kind)

beforeAll(async () => {
  const a = conn("postgres")
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()
  client = conn(DB)
  await client.connect()
  await client.query(SCHEMA)
  // The C-12 recorder installs triggers on `price`, so the table exists first.
  await client.query(
    fs.readFileSync(path.join(MIGRATIONS, "2026-09-04-ubid-price-history.sql"), "utf8")
  )
  await client.query(
    fs.readFileSync(path.join(MIGRATIONS, "2026-12-25-ubid-engagement.sql"), "utf8")
  )
}, 60000)

afterAll(async () => {
  if (client) await client.end()
  const a = conn("postgres")
  await a.connect()
  await a.query(`DROP DATABASE IF EXISTS "${DB}"`)
  await a.end()
}, 60000)

beforeEach(async () => {
  await client.query(`TRUNCATE price, price_rule, price_list, price_list_rule,
    cart, cart_line_item, cart_line_item_offer_offer,
    offer_inventory_item, inventory_level`)
  await client.query(`ALTER TABLE ubid_price_history DISABLE TRIGGER ubid_ph_no_delete`)
  await client.query(`DELETE FROM ubid_price_history`)
  await client.query(`ALTER TABLE ubid_price_history ENABLE TRIGGER ubid_ph_no_delete`)
  await client.query(`UPDATE ubid_engagement_flag SET enabled = false`)
})

describe("the cart_nudges flag decides whether the surface exists", () => {
  it("🔑 returns nothing at all when the flag is off, however much is true", async () => {
    const offer = "offer_flagoff"
    await basePrice(offer, 1000)
    await client.query(`UPDATE price SET amount = 1500 WHERE price_list_id IS NULL`)
    await stock(offer, 2)
    const cart = await cartWith([{ offer_id: offer, unit_price: 1000 }])

    const result = await cartNudgesFor(knex, cart)
    expect(result.nudges).toEqual([])
    expect(result.cart_id).toBe(cart)
  })

  it("a cart with nothing notable in it returns an empty list", async () => {
    await enableFlag("cart_nudges")
    await enableFlag("low_stock_badge", { threshold: 5 })
    const offer = "offer_quiet"
    await basePrice(offer, 1000)
    await stock(offer, 50)
    const cart = await cartWith([{ offer_id: offer, unit_price: 1000 }])

    expect((await cartNudgesFor(knex, cart)).nudges).toEqual([])
  })

  it("an unknown cart is an empty list, not an error", async () => {
    await enableFlag("cart_nudges")
    expect((await cartNudgesFor(knex, "cart_nope")).nudges).toEqual([])
  })
})

describe("price changed — the increase", () => {
  beforeEach(() => enableFlag("cart_nudges"))

  it("✅ POSITIVE CONTROL: a real rise reports both real numbers", async () => {
    const offer = "offer_up"
    await basePrice(offer, 1000)
    const cart = await cartWith([{ offer_id: offer, unit_price: 1000, quantity: 2 }])
    await client.query(`UPDATE price SET amount = 1500 WHERE price_list_id IS NULL`)

    const { nudges } = await cartNudgesFor(knex, cart)
    expect(kinds(nudges)).toEqual(["price_increased"])
    const nudge = nudges[0] as PriceIncreasedNudge
    expect(nudge.was_minor).toBe(100000)
    expect(nudge.now_minor).toBe(150000)
    expect(nudge.quantity).toBe(2)
    expect(nudge.offer_id).toBe(offer)
  })

  it("🔑 a BASELINE cannot back the 'was' of a rise either", async () => {
    const offer = "offer_up_baseline"
    let price_id = ""
    await withoutRecorder(async () => {
      price_id = await basePrice(offer, 1000)
    })
    await baselineRow(price_id, 100000)
    const cart = await cartWith([{ offer_id: offer, unit_price: 1000 }])
    await client.query(`UPDATE price SET amount = 1500 WHERE id = $1`, [price_id])

    // The rise itself is recorded, but the price the buyer was quoted exists
    // only as a baseline, so there is no recorded "was" to state.
    expect((await cartNudgesFor(knex, cart)).nudges).toEqual([])
  })

  it("🔑 a price uBid never recorded showing is never quoted back", async () => {
    const offer = "offer_up_unrecorded"
    await basePrice(offer, 1000)
    // A line sitting at a price that is in no history row — a negotiated or
    // stale amount. Nothing may be said about what it "was".
    const cart = await cartWith([{ offer_id: offer, unit_price: 777 }])

    expect((await cartNudgesFor(knex, cart)).nudges).toEqual([])
  })

  it("a tax-inclusive line is not compared against a catalogue amount", async () => {
    const offer = "offer_taxinc"
    await basePrice(offer, 1000)
    const cart = await cartWith([{ offer_id: offer, unit_price: 1000, tax_inclusive: true }])
    await client.query(`UPDATE price SET amount = 1500 WHERE price_list_id IS NULL`)

    expect((await cartNudgesFor(knex, cart)).nudges).toEqual([])
  })

  it("a line with no offer link produces nothing", async () => {
    const cart = await cartWith([{ unit_price: 1000 }])
    expect((await cartNudgesFor(knex, cart)).nudges).toEqual([])
  })
})

describe("🔒 price changed — a DROP is a discount claim and goes through the guard", () => {
  beforeEach(() => enableFlag("cart_nudges"))

  it("✅ POSITIVE CONTROL: a substantiated drop reports the GUARD's numbers", async () => {
    const offer = "offer_drop"
    await basePrice(offer, 2000)
    await livePromo(offer, 1500)
    const cart = await cartWith([{ offer_id: offer, unit_price: 2000 }])

    const { nudges } = await cartNudgesFor(knex, cart)
    expect(kinds(nudges)).toEqual(["price_dropped"])
    const nudge = nudges[0] as PriceDroppedNudge
    // The reference is the lowest prior OBSERVED price above the current one.
    expect(nudge.was_minor).toBe(200000)
    expect(nudge.now_minor).toBe(150000)
    expect(nudge.discount_pct).toBe(25)
  })

  it("🔑 a drop history cannot substantiate makes NO claim — only a BASELINE exists", async () => {
    const offer = "offer_drop_baseline"
    let price_id = ""
    await withoutRecorder(async () => {
      price_id = await basePrice(offer, 3000)
      await livePromo(offer, 2000)
    })
    await baselineRow(price_id, 300000)
    const cart = await cartWith([{ offer_id: offer, unit_price: 3000 }])

    // The price really did fall — and it is still not sayable.
    expect((await cartNudgesFor(knex, cart)).nudges).toEqual([])
  })

  it("🔑 a drop with no recorded history at all makes no claim", async () => {
    const offer = "offer_drop_nohistory"
    await withoutRecorder(async () => {
      await basePrice(offer, 3000)
      await livePromo(offer, 2000)
    })
    const cart = await cartWith([{ offer_id: offer, unit_price: 3000 }])

    expect((await cartNudgesFor(knex, cart)).nudges).toEqual([])
  })

  it("🔑 a raise-then-drop spike cannot become the 'was'", async () => {
    const offer = "offer_spike"
    const price_id = await basePrice(offer, 1000)
    // The manufactured spike, and straight back down again.
    await client.query(`UPDATE price SET amount = 9999 WHERE id = $1`, [price_id])
    await client.query(`UPDATE price SET amount = 1000 WHERE id = $1`, [price_id])
    await livePromo(offer, 900)
    const cart = await cartWith([{ offer_id: offer, unit_price: 1000 }])

    const { nudges } = await cartNudgesFor(knex, cart)
    expect(kinds(nudges)).toEqual(["price_dropped"])
    const nudge = nudges[0] as PriceDroppedNudge
    // 100000, the lowest observed price above the current one — never 999900.
    expect(nudge.was_minor).toBe(100000)
    expect(nudge.discount_pct).toBe(10)
  })

  it("an unpriced offer says nothing", async () => {
    const cart = await cartWith([{ offer_id: "offer_unpriced", unit_price: 1000 }])
    expect((await cartNudgesFor(knex, cart)).nudges).toEqual([])
  })
})

describe("🔒 low stock in your cart", () => {
  beforeEach(async () => {
    await enableFlag("cart_nudges")
    await enableFlag("low_stock_badge", { threshold: 5 })
  })

  it("✅ POSITIVE CONTROL: a genuinely low line reports its real remainder", async () => {
    const offer = "offer_low"
    await basePrice(offer, 1000)
    await stock(offer, 10, 7)
    const cart = await cartWith([{ offer_id: offer, unit_price: 1000, quantity: 2 }])

    const { nudges } = await cartNudgesFor(knex, cart)
    expect(kinds(nudges)).toEqual(["low_stock"])
    const nudge = nudges[0] as LowStockNudge
    // Stocked minus reserved. No padding, no floor, no multiplier.
    expect(nudge.remaining).toBe(3)
    expect(nudge.quantity).toBe(2)
  })

  it("🔑 UNKNOWN stock produces no nudge — null is not low", async () => {
    const offer = "offer_unknown_stock"
    await basePrice(offer, 1000)
    const cart = await cartWith([{ offer_id: offer, unit_price: 1000 }])

    expect((await cartNudgesFor(knex, cart)).nudges).toEqual([])
  })

  it("🔑 zero stock is not 'only 0 left'", async () => {
    const offer = "offer_zero"
    await basePrice(offer, 1000)
    await stock(offer, 4, 4)
    const cart = await cartWith([{ offer_id: offer, unit_price: 1000 }])

    expect((await cartNudgesFor(knex, cart)).nudges).toEqual([])
  })

  it("respects the threshold boundary from the flag's own config", async () => {
    const offer = "offer_boundary"
    await basePrice(offer, 1000)
    await stock(offer, 5)
    const cart = await cartWith([{ offer_id: offer, unit_price: 1000 }])
    expect(kinds((await cartNudgesFor(knex, cart)).nudges)).toEqual(["low_stock"])

    await client.query(`UPDATE inventory_level SET stocked_quantity = 6`)
    expect((await cartNudgesFor(knex, cart)).nudges).toEqual([])
  })

  it("🔑 low_stock_badge off suppresses the stock nudge and nothing else", async () => {
    await client.query(`UPDATE ubid_engagement_flag SET enabled = false WHERE key = 'low_stock_badge'`)
    const offer = "offer_low_flagoff"
    await basePrice(offer, 1000)
    await stock(offer, 2)
    const cart = await cartWith([{ offer_id: offer, unit_price: 1000 }])
    expect((await cartNudgesFor(knex, cart)).nudges).toEqual([])

    await client.query(`UPDATE price SET amount = 1500 WHERE price_list_id IS NULL`)
    expect(kinds((await cartNudgesFor(knex, cart)).nudges)).toEqual(["price_increased"])
  })
})

describe("a whole cart, read at once", () => {
  it("✅ POSITIVE CONTROL: both nudges appear together with their real numbers", async () => {
    await enableFlag("cart_nudges")
    await enableFlag("low_stock_badge", { threshold: 5 })

    const dropping = "offer_both_drop"
    await basePrice(dropping, 2000)
    await livePromo(dropping, 1500)
    await stock(dropping, 3)

    const quiet = "offer_both_quiet"
    await basePrice(quiet, 500)
    await stock(quiet, 80)

    const cart = await cartWith([
      { offer_id: dropping, unit_price: 2000, quantity: 1, title: "Dropping" },
      { offer_id: quiet, unit_price: 500, quantity: 4, title: "Quiet" },
    ])

    const { nudges } = await cartNudgesFor(knex, cart)
    expect(kinds(nudges)).toEqual(["price_dropped", "low_stock"])
    expect((nudges[0] as PriceDroppedNudge).discount_pct).toBe(25)
    expect((nudges[1] as LowStockNudge).remaining).toBe(3)
    expect(nudges.every((n) => n.offer_id === dropping)).toBe(true)
  })

  it("a completed cart is an order, and is not nudged", async () => {
    await enableFlag("cart_nudges")
    const offer = "offer_completed"
    await basePrice(offer, 1000)
    const cart = await cartWith([{ offer_id: offer, unit_price: 1000 }])
    await client.query(`UPDATE price SET amount = 1500 WHERE price_list_id IS NULL`)
    await client.query(`UPDATE cart SET completed_at = now() WHERE id = $1`, [cart])

    expect((await cartNudgesFor(knex, cart)).nudges).toEqual([])
  })
})

describe("corroborating a quoted price against recorded history", () => {
  it("finds an observed amount and refuses a baseline one", async () => {
    const offer = "offer_corroborate"
    const observed = await basePrice(offer, 1200)
    let baselined = ""
    await withoutRecorder(async () => {
      baselined = await basePrice(offer, 1300)
    })
    await baselineRow(baselined, 130000)
    const at = new Date(Date.now() + 60_000)

    expect(await quotedPriceWasRecorded(knex, offer, CURRENCY, 120000, at)).toBe(true)
    expect(await quotedPriceWasRecorded(knex, offer, CURRENCY, 130000, at)).toBe(false)
    expect(await quotedPriceWasRecorded(knex, offer, CURRENCY, 999999, at)).toBe(false)
    expect(await quotedPriceWasRecorded(knex, "offer_other", CURRENCY, 120000, at)).toBe(false)
    expect(observed).not.toBe(baselined)
  })

  it("will not reach back past the moment the line was added", async () => {
    const offer = "offer_corroborate_time"
    await basePrice(offer, 1200)
    const before = new Date(Date.now() - 86_400_000)
    expect(await quotedPriceWasRecorded(knex, offer, CURRENCY, 120000, before)).toBe(false)
  })
})
