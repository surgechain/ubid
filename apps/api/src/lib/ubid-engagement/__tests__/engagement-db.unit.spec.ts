/**
 * Phase 0 foundations, against a real database.
 *
 * The assertions that matter most are the ones that prove the engine CANNOT
 * fabricate urgency: unknown stock shows nothing, a zero-data product shows
 * nothing, and a countdown is the deal's own ends_at with no restart.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { flagFor, configInt } from "../flags"
import { recordEvent, countEvents } from "../events"
import { grant, spend, balanceFor } from "../ledger"
import { badgesFrom, scarcityBadgesFor } from "../badges"
import { dealWindow, soldSince, cartsHolding, stockForOffer } from "../scarcity"
import { RewardRejected } from "../errors"
import type { ScarcitySignal } from "../types"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_engagement_test_${Date.now()}`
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

/**
 * Release N callers simultaneously.
 *
 * Without this, a "concurrent" test is just sequential: the first client's
 * write commits before the second even starts, so a missing lock is invisible.
 * Two earlier attempts at the overdraw test failed exactly that way — they
 * passed with the advisory lock removed, which means they proved nothing.
 */
const barrierFor = (n: number) => {
  let arrived = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  return async () => {
    arrived += 1
    if (arrived >= n) release()
    await gate
  }
}

const SIGNAL = (over: Partial<ScarcitySignal> = {}): ScarcitySignal => ({
  variant_id: "var_1", stock: 3, sold_24h: 10, carts_now: 7, ...over,
})

const OPTS = {
  lowStockEnabled: true, threshold: 5,
  socialEnabled: true, minSold: 3, minCarts: 3,
}

beforeAll(async () => {
  const a = conn("postgres")
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()
  client = conn(DB)
  await client.connect()
  for (const f of [
    "2026-12-25-ubid-engagement.sql",
    "2026-12-25-ubid-engagement-no-overdraw.sql",
  ]) {
    await client.query(fs.readFileSync(path.join(MIGRATIONS, f), "utf8"))
  }
  // The real tables the scarcity reads join against, in the shape the live
  // database actually has.
  //
  // 🚨 This harness previously created ONLY price_list, so soldSince and
  // cartsHolding were never executed against anything. soldSince joined
  // columns that do not exist, threw on every call, and its catch returned 0 —
  // so "N sold" was permanently zero and 20 tests passed. The column names
  // below are taken from the live schema deliberately: order quantity and the
  // order link live on order_item, and the link column is order_line_item_id.
  await client.query(`CREATE TABLE price_list (
    id text PRIMARY KEY, status text NOT NULL DEFAULT 'draft',
    starts_at timestamptz, ends_at timestamptz, deleted_at timestamptz
  )`)
  await client.query(`CREATE TABLE "order" (
    id text PRIMARY KEY, version integer NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    canceled_at timestamptz, deleted_at timestamptz
  )`)
  await client.query(`CREATE TABLE order_item (
    id text PRIMARY KEY, item_id text NOT NULL, order_id text NOT NULL,
    version integer NOT NULL DEFAULT 1, quantity numeric NOT NULL DEFAULT 0
  )`)
  await client.query(`CREATE TABLE order_order_line_item_offer_offer (
    id text PRIMARY KEY, order_line_item_id text NOT NULL, offer_id text NOT NULL,
    deleted_at timestamptz
  )`)
  await client.query(`CREATE TABLE cart (
    id text PRIMARY KEY, updated_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz, deleted_at timestamptz
  )`)
  await client.query(`CREATE TABLE cart_line_item (
    id text PRIMARY KEY, cart_id text NOT NULL, deleted_at timestamptz
  )`)
  await client.query(`CREATE TABLE cart_line_item_offer_offer (
    id text PRIMARY KEY, line_item_id text NOT NULL, offer_id text NOT NULL,
    deleted_at timestamptz
  )`)
  await client.query(`CREATE TABLE offer_inventory_item (
    id text PRIMARY KEY, offer_id text NOT NULL, inventory_item_id text NOT NULL,
    required_quantity integer NOT NULL DEFAULT 1, deleted_at timestamptz
  )`)
  await client.query(`CREATE TABLE inventory_level (
    id text PRIMARY KEY, inventory_item_id text NOT NULL,
    stocked_quantity numeric NOT NULL DEFAULT 0,
    reserved_quantity numeric NOT NULL DEFAULT 0, deleted_at timestamptz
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
  await client.query(
    `TRUNCATE ubid_engagement_ledger_entry, ubid_engagement_event, price_list,
              "order", order_item, order_order_line_item_offer_offer,
              cart, cart_line_item, cart_line_item_offer_offer,
              offer_inventory_item, inventory_level`
  )
  await client.query("UPDATE ubid_engagement_flag SET enabled = false")
})

describe("rewards ledger — append-only and idempotent", () => {
  const base = {
    customer_id: "cus_1", currency_code: "php", entry_type: "CHECKIN_REWARD" as const,
  }

  it("grants, and the balance is the sum of entries", async () => {
    await grant(knex, { ...base, amount_minor: 500, idempotency_key: "k1" })
    await grant(knex, { ...base, amount_minor: 250, idempotency_key: "k2" })
    const b = await balanceFor(knex, "cus_1", "php")
    expect(b.balance_minor).toBe(750)
    expect(b.entry_count).toBe(2)
  })

  it("🔑 the SAME idempotency key never grants twice", async () => {
    const first = await grant(knex, { ...base, amount_minor: 500, idempotency_key: "spin-cus_1-2026-12-25" })
    const second = await grant(knex, { ...base, amount_minor: 500, idempotency_key: "spin-cus_1-2026-12-25" })
    expect(second.duplicate).toBe(true)
    expect(second.id).toBe(first.id)
    // The balance is what proves it: a replay that paid twice would read 1000.
    expect((await balanceFor(knex, "cus_1", "php")).balance_minor).toBe(500)
  })

  it("🔑 the ledger is append-only — the DATABASE refuses update and delete", async () => {
    const { id } = await grant(knex, { ...base, amount_minor: 500, idempotency_key: "k3" })
    await expect(
      knex.raw(`UPDATE ubid_engagement_ledger_entry SET amount_minor = 99999 WHERE id = :id`, { id })
    ).rejects.toThrow(/append-only/)
    await expect(
      knex.raw(`DELETE FROM ubid_engagement_ledger_entry WHERE id = :id`, { id })
    ).rejects.toThrow(/append-only/)
  })

  it("refuses a zero amount, a float, and a wrong-signed grant", async () => {
    await expect(grant(knex, { ...base, amount_minor: 0, idempotency_key: "z" }))
      .rejects.toThrow(RewardRejected)
    await expect(grant(knex, { ...base, amount_minor: 10.5, idempotency_key: "f" }))
      .rejects.toThrow(RewardRejected)
    await expect(grant(knex, { ...base, amount_minor: -500, idempotency_key: "n" }))
      .rejects.toThrow(/must credit/)
  })

  it("spends, and refuses to overdraw", async () => {
    await grant(knex, { ...base, amount_minor: 1000, idempotency_key: "k4" })
    await spend(knex, { customer_id: "cus_1", amount_minor: 400, currency_code: "php", idempotency_key: "s1" })
    expect((await balanceFor(knex, "cus_1", "php")).balance_minor).toBe(600)
    await expect(spend(knex, {
      customer_id: "cus_1", amount_minor: 9999, currency_code: "php", idempotency_key: "s2",
    })).rejects.toThrow(/cannot cover/)
  })

  it("🔑 FIVE racing spends cannot overdraw, and the naive control proves the race is real", async () => {
    const CLIENTS = 5
    const SPEND = 400
    // 1000 funds exactly two spends of 400. Five racers ask for 2000.
    await grant(knex, { ...base, amount_minor: 1000, idempotency_key: "race-fund" })

    const racers = Array.from({ length: CLIENTS }, () => conn(DB))
    await Promise.all(racers.map((c) => c.connect()))

    const gate = barrierFor(CLIENTS)
    const results = await Promise.all(
      racers.map(async (c, n) => {
        // Every racer reaches its INSERT before any of them commits, so each
        // trigger would read the same pre-spend balance if nothing serialised
        // them. The advisory lock is what forces them into single file.
        await gate()
        return c
          .query(
            `INSERT INTO ubid_engagement_ledger_entry
               (id, customer_id, amount_minor, currency_code, entry_type, idempotency_key)
             VALUES ($1,'cus_1',$2,'php','SPEND',$3)`,
            [`race_${n}`, -SPEND, `race-${n}`]
          )
          .then(() => true)
          .catch(() => false)
      })
    )
    await Promise.all(racers.map((c) => c.end().catch(() => undefined)))

    const granted = results.filter(Boolean).length
    expect(granted).toBe(2)
    // The balance is the proof. Without the lock every racer sees 1000, all
    // five succeed, and this reads -1000.
    expect((await balanceFor(knex, "cus_1", "php")).balance_minor).toBe(200)
  })

  it("⚠️ CONTROL: the naive check-then-insert OVERDRAWS through the same barrier", async () => {
    // The implementation the trigger exists to replace: read the balance, then
    // insert if it looks affordable. Asserted loudly, because if this control
    // ever reports 2 the barrier is not producing a real race and the test
    // above proves nothing.
    const CLIENTS = 5
    await knex.raw(
      `CREATE TABLE IF NOT EXISTS naive_balance (id text PRIMARY KEY, amount_minor bigint NOT NULL)`
    )
    await knex.raw(`TRUNCATE naive_balance`)
    await knex.raw(`INSERT INTO naive_balance (id, amount_minor) VALUES ('fund', 1000)`)

    const racers = Array.from({ length: CLIENTS }, () => conn(DB))
    await Promise.all(racers.map((c) => c.connect()))

    const gate = barrierFor(CLIENTS)
    const results = await Promise.all(
      racers.map(async (c, n) => {
        const seen = await c.query(`SELECT COALESCE(sum(amount_minor),0)::bigint AS b FROM naive_balance`)
        await gate()
        if (Number(seen.rows[0].b) < 400) return false
        await c.query(`INSERT INTO naive_balance (id, amount_minor) VALUES ($1, -400)`, [`n_${n}`])
        return true
      })
    )
    await Promise.all(racers.map((c) => c.end().catch(() => undefined)))

    expect(results.filter(Boolean).length).toBeGreaterThan(2)
    const { rows } = await knex.raw(`SELECT COALESCE(sum(amount_minor),0)::bigint AS b FROM naive_balance`)
    expect(Number(rows[0].b)).toBeLessThan(200)
  })

  it("a grant is never blocked by the overdraw guard", async () => {
    await Promise.all([
      grant(knex, { ...base, amount_minor: 100, idempotency_key: "par-1" }),
      grant(knex, { ...base, amount_minor: 100, idempotency_key: "par-2" }),
      grant(knex, { ...base, amount_minor: 100, idempotency_key: "par-3" }),
    ])
    expect((await balanceFor(knex, "cus_1", "php")).balance_minor).toBe(300)
  })

  it("a customer with no entries has a zero balance, not an error", async () => {
    expect((await balanceFor(knex, "cus_nobody", "php")).balance_minor).toBe(0)
  })
})

describe("feature flags — fail closed", () => {
  it("an unknown key is disabled", async () => {
    expect((await flagFor(knex, "no_such_feature")).enabled).toBe(false)
  })

  it("🔑 flags off means no badge is computed at all", async () => {
    const badges = await scarcityBadgesFor(knex, "offer_1", "var_1")
    expect(badges).toEqual({ low_stock: null, sold_24h: null, carts_now: null })
  })

  it("🔑 flags off means no badge is computed AND no scarcity table is read", async () => {
    // "Flags off means no UI and no query" is a claim about the STATEMENTS
    // issued, and the returned badges cannot witness it: with both flags off
    // the all-null answer is identical whether the reads were skipped or ran
    // and were discarded. So the statements are recorded.
    const seen: string[] = []
    const watched = {
      raw: async (sql: string, binds: Record<string, unknown> = {}) => {
        seen.push(sql)
        return knex.raw(sql, binds)
      },
    }

    const badges = await scarcityBadgesFor(watched, "offer_1", "var_1")
    expect(badges).toEqual({ low_stock: null, sold_24h: null, carts_now: null })

    // Exactly the two flag lookups, and nothing else.
    expect(seen).toHaveLength(2)
    for (const sql of seen) {
      expect(sql).toContain("ubid_engagement_flag")
    }
    for (const table of [
      "offer_inventory_item",
      "inventory_level",
      "order_order_line_item_offer_offer",
      "order_item",
      "cart_line_item_offer_offer",
    ]) {
      expect(seen.some((sql) => sql.includes(table))).toBe(false)
    }
  })

  it("config falls back when absent or nonsense", async () => {
    const flag = { key: "k", enabled: true, config: { threshold: -2, other: "x" } }
    expect(configInt(flag, "threshold", 5)).toBe(5)
    expect(configInt(flag, "missing", 7)).toBe(7)
  })
})

describe("🔒 scarcity badges cannot fabricate urgency", () => {
  it("shows real stock only at or under the threshold", () => {
    expect(badgesFrom(SIGNAL({ stock: 3 }), OPTS).low_stock).toBe(3)
    expect(badgesFrom(SIGNAL({ stock: 5 }), OPTS).low_stock).toBe(5)
    expect(badgesFrom(SIGNAL({ stock: 6 }), OPTS).low_stock).toBeNull()
  })

  it("🔑 UNKNOWN stock shows nothing — null is not zero", () => {
    expect(badgesFrom(SIGNAL({ stock: null }), OPTS).low_stock).toBeNull()
  })

  it("🔑 zero stock shows nothing rather than 'only 0 left'", () => {
    expect(badgesFrom(SIGNAL({ stock: 0 }), OPTS).low_stock).toBeNull()
  })

  it("🔑 a product with no sales and no carts shows nothing", () => {
    const badges = badgesFrom(SIGNAL({ stock: null, sold_24h: 0, carts_now: 0 }), OPTS)
    expect(badges).toEqual({ low_stock: null, sold_24h: null, carts_now: null })
  })

  it("🔑 a configured minimum of ZERO publishes nothing — the floor is 1", () => {
    // `configInt` accepts 0, so `min_sold_24h: 0` and `min_carts: 0` are
    // reachable operator config, not hypotheticals. Without the floor
    // `0 >= 0` holds and EVERY product in the catalogue starts carrying
    // "0 sold in the last 24h" and "0 people have this in their cart" — a
    // badge that is true, useless, and reads as a broken page.
    expect(configInt({ key: "social_proof", enabled: true, config: { min_sold_24h: 0 } }, "min_sold_24h", 3)).toBe(0)

    const zeroed = { ...OPTS, minSold: 0, minCarts: 0 }
    expect(badgesFrom(SIGNAL({ sold_24h: 0, carts_now: 0 }), zeroed)).toEqual({
      low_stock: 3,
      sold_24h: null,
      carts_now: null,
    })
    // The floor is 1, not a blanket suppression: one real sale still shows.
    expect(badgesFrom(SIGNAL({ sold_24h: 1, carts_now: 1 }), zeroed)).toMatchObject({
      sold_24h: 1,
      carts_now: 1,
    })
  })

  it("suppresses a true number below the minimum, and never invents one", () => {
    expect(badgesFrom(SIGNAL({ sold_24h: 2, carts_now: 2 }), OPTS).sold_24h).toBeNull()
    expect(badgesFrom(SIGNAL({ sold_24h: 3, carts_now: 3 }), OPTS).sold_24h).toBe(3)
    // The shown figure is exactly the real one — no padding, no multiplier.
    expect(badgesFrom(SIGNAL({ sold_24h: 41 }), OPTS).sold_24h).toBe(41)
  })
})

describe("🔒 countdowns come from the deal's real ends_at", () => {
  const mkList = async (id: string, status: string, starts: string | null, ends: string | null) =>
    knex.raw(
      `INSERT INTO price_list (id, status, starts_at, ends_at) VALUES (:id, :s, :st, :en)`,
      { id, s: status, st: starts, en: ends }
    )

  it("returns the stored ends_at, and the server decides whether it ended", async () => {
    const future = new Date(Date.now() + 3600_000).toISOString()
    await mkList("pl_live", "active", null, future)
    const w = await dealWindow(knex, "pl_live")
    expect(w?.ends_at.toISOString()).toBe(new Date(future).toISOString())
    expect(w?.ended).toBe(false)
  })

  it("🔑 an expired deal reports ENDED — there is no restart", async () => {
    const past = new Date(Date.now() - 3600_000).toISOString()
    await mkList("pl_done", "active", null, past)
    const w = await dealWindow(knex, "pl_done")
    expect(w?.ended).toBe(true)
    // Read again: a timer that reset would report a fresh future end time.
    const again = await dealWindow(knex, "pl_done")
    expect(again?.ends_at.toISOString()).toBe(w?.ends_at.toISOString())
    expect(again?.ended).toBe(true)
  })

  it("a deal with no end time has no countdown", async () => {
    await mkList("pl_open", "active", null, null)
    expect(await dealWindow(knex, "pl_open")).toBeNull()
  })
})

describe("🚨 the scarcity reads run against the REAL schema", () => {
  const sold = async (offer: string, qty: number, when: Date, canceled = false) => {
    const o = `o_${offer}_${qty}_${when.getTime()}${canceled ? "_x" : ""}`
    await knex.raw(
      `INSERT INTO "order" (id, created_at, canceled_at) VALUES (:id, :at, :cx)`,
      { id: o, at: when, cx: canceled ? when : null }
    )
    await knex.raw(
      `INSERT INTO order_item (id, item_id, order_id, quantity) VALUES (:id, :li, :o, :q)`,
      { id: `oi_${o}`, li: `li_${o}`, o, q: qty }
    )
    await knex.raw(
      `INSERT INTO order_order_line_item_offer_offer (id, order_line_item_id, offer_id)
       VALUES (:id, :li, :offer)`,
      { id: `lk_${o}`, li: `li_${o}`, offer }
    )
  }

  it("🔑 soldSince returns the REAL quantity — the query must actually execute", async () => {
    await sold("offer_a", 3, new Date(Date.now() - 3600_000))
    await sold("offer_a", 4, new Date(Date.now() - 7200_000))
    // Outside the window, and a cancelled order inside it: neither counts.
    await sold("offer_a", 99, new Date(Date.now() - 48 * 3600_000))
    await sold("offer_a", 50, new Date(Date.now() - 3600_000), true)
    expect(await soldSince(knex, "offer_a", new Date(Date.now() - 24 * 3600_000))).toBe(7)
  })

  it("an offer nobody ordered is 0, and that is a real answer", async () => {
    expect(await soldSince(knex, "offer_none", new Date(Date.now() - 24 * 3600_000))).toBe(0)
  })

  it("🔑 a BROKEN read returns null, not 0 — unknown is never a number", async () => {
    const broken = { raw: async () => { throw new Error("relation does not exist") } }
    expect(await soldSince(broken, "offer_a", new Date())).toBeNull()
    expect(await cartsHolding(broken, "offer_a")).toBeNull()
    expect(await stockForOffer(broken, "offer_a")).toBeNull()
  })

  it("cartsHolding counts live carts and ignores stale ones", async () => {
    const mk = async (id: string, updated: Date, completed = false) => {
      await knex.raw(
        `INSERT INTO cart (id, updated_at, completed_at) VALUES (:id, :u, :c)`,
        { id, u: updated, c: completed ? updated : null }
      )
      await knex.raw(`INSERT INTO cart_line_item (id, cart_id) VALUES (:li, :id)`,
        { li: `cli_${id}`, id })
      await knex.raw(
        `INSERT INTO cart_line_item_offer_offer (id, line_item_id, offer_id)
         VALUES (:lk, :li, 'offer_c')`, { lk: `lk_${id}`, li: `cli_${id}` })
    }
    await mk("c_fresh", new Date())
    await mk("c_stale", new Date(Date.now() - 40 * 24 * 3600_000))
    await mk("c_done", new Date(), true)
    expect(await cartsHolding(knex, "offer_c")).toBe(1)
  })

  it("stock is stocked minus reserved, and absent inventory is unknown", async () => {
    await knex.raw(
      `INSERT INTO offer_inventory_item (id, offer_id, inventory_item_id)
       VALUES ('oii_1','offer_s','inv_1')`
    )
    await knex.raw(
      `INSERT INTO inventory_level (id, inventory_item_id, stocked_quantity, reserved_quantity)
       VALUES ('il_1','inv_1',10,7)`
    )
    expect(await stockForOffer(knex, "offer_s")).toBe(3)
    expect(await stockForOffer(knex, "offer_absent")).toBeNull()
  })
})

describe("events", () => {
  it("records and counts within a window", async () => {
    await recordEvent(knex, { type: "PRODUCT_VIEW", customer_id: "cus_1", ref_type: "product", ref_id: "p1" })
    await recordEvent(knex, { type: "PRODUCT_VIEW", customer_id: "cus_1", ref_type: "product", ref_id: "p2" })
    const n = await countEvents(knex, {
      type: "PRODUCT_VIEW", customer_id: "cus_1", since: new Date(Date.now() - 3600_000),
    })
    expect(n).toBe(2)
  })

  it("refuses an event with neither a customer nor a session", async () => {
    expect(await recordEvent(knex, { type: "PRODUCT_VIEW" })).toBe(false)
  })

  it("🔑 recording never breaks browsing — a bad write returns false", async () => {
    expect(await recordEvent(knex, {
      type: "NOT_A_TYPE" as never, customer_id: "cus_1",
    })).toBe(false)
  })
})
