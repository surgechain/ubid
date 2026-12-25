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
import { dealWindow } from "../scarcity"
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

const SIGNAL = (over: Partial<ScarcitySignal> = {}): ScarcitySignal => ({
  variant_id: "var_1", stock: 3, sold_24h: 10, sold_7d: 40, carts_now: 7, ...over,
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
  await client.query(
    fs.readFileSync(path.join(MIGRATIONS, "2026-12-25-ubid-engagement.sql"), "utf8")
  )
  // The real tables the scarcity reads join against. Only the columns used.
  await client.query(`CREATE TABLE price_list (
    id text PRIMARY KEY, status text NOT NULL DEFAULT 'draft',
    starts_at timestamptz, ends_at timestamptz, deleted_at timestamptz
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
  await client.query("TRUNCATE ubid_engagement_ledger_entry, ubid_engagement_event, price_list")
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
    const badges = badgesFrom(SIGNAL({ stock: null, sold_24h: 0, sold_7d: 0, carts_now: 0 }), OPTS)
    expect(badges).toEqual({ low_stock: null, sold_24h: null, carts_now: null })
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
