/**
 * Phase 1 deal countdowns and the "deals ending soon" shelf, against a real
 * database.
 *
 * The assertions that matter are the ones that prove the countdown cannot
 * fabricate urgency: it equals the stored `ends_at` to the millisecond, the
 * same deal read twice reports the same end time, an expired deal reports
 * `ended` and never reaches the shelf, and the shelf never advertises a deal
 * whose price the public reader would refuse to give a buyer.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { dealCountdown, dealsEndingSoon, shelfSettings } from "../deals"
import { GET as shelfRoute } from "../ending-soon/route"
import { GET as countdownRoute } from "../[id]/countdown/route"

const MIGRATIONS = path.join(__dirname, "../../../../../../../../ops/migrations")
const DB = `ubid_deals_test_${Date.now()}`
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
    const res = await client.query(
      text,
      names.map((n) => binds[n])
    )
    const rows: Array<Record<string, unknown>> = res.rows
    return { rows }
  },
}

const HOUR = 3600_000

/**
 * An instant with milliseconds that are neither zero nor a round ten, so a
 * stringify-then-parse anywhere in the read path shows up as a failure rather
 * than as a near-miss nobody notices.
 */
const withMillis = (offsetMs: number, millis: number): Date =>
  new Date(Math.floor(Date.now() / 1000) * 1000 + offsetMs + millis)

const mkSeller = (id: string, status = "open") =>
  knex.raw(
    `INSERT INTO seller (id, status) VALUES (:id, :s)
     ON CONFLICT (id) DO UPDATE SET status = :s`,
    { id, s: status }
  )

const mkOffer = async (id: string, seller_id = "sel_open") => {
  await knex.raw(`INSERT INTO offer (id, seller_id) VALUES (:id, :s)`, {
    id,
    s: seller_id,
  })
}

const mkPrice = async (
  id: string,
  offer_id: string,
  amount: number,
  price_list_id: string | null,
  currency = "php"
) => {
  await knex.raw(
    `INSERT INTO price (id, amount, currency_code, price_list_id)
     VALUES (:id, :a, :c, :pl)`,
    { id, a: amount, c: currency, pl: price_list_id }
  )
  await knex.raw(
    `INSERT INTO price_rule (id, price_id, attribute, value)
     VALUES (:id, :p, 'offer_id', :v)`,
    { id: `pr_${id}`, p: id, v: offer_id }
  )
}

const mkList = async (
  id: string,
  status: string,
  ends_at: Date | null,
  starts_at: Date | null = null
) => {
  await knex.raw(
    `INSERT INTO price_list (id, status, starts_at, ends_at)
     VALUES (:id, :s, :st, :en)`,
    { id, s: status, st: starts_at, en: ends_at }
  )
}

/** A deal a buyer can genuinely take: open seller, public list, cheaper price. */
const mkGenuineDeal = async (
  opts: {
    list: string
    offer: string
    ends_at: Date
    starts_at?: Date | null
    status?: string
    base?: number
    promo?: number
    seller?: string
  }
) => {
  await mkOffer(opts.offer, opts.seller ?? "sel_open")
  await mkList(
    opts.list,
    opts.status ?? "active",
    opts.ends_at,
    opts.starts_at ?? null
  )
  await mkPrice(`p_base_${opts.offer}`, opts.offer, opts.base ?? 1000, null)
  await mkPrice(
    `p_promo_${opts.list}_${opts.offer}`,
    opts.offer,
    opts.promo ?? 700,
    opts.list
  )
}

const setFlag = (key: string, enabled: boolean, config?: Record<string, unknown>) =>
  knex.raw(
    `UPDATE ubid_engagement_flag SET enabled = :e, config = COALESCE(:c::jsonb, config) WHERE key = :k`,
    { k: key, e: enabled, c: config ? JSON.stringify(config) : null }
  )

interface Captured {
  status: number
  body: Record<string, unknown>
}

interface FakeRes {
  status: (code: number) => FakeRes
  json: (body: Record<string, unknown>) => FakeRes
}

const callRoute = async (
  handler: (req: MedusaRequest, res: MedusaResponse) => unknown,
  query: Record<string, string>,
  params: Record<string, string> = {}
): Promise<Captured> => {
  const captured: Captured = { status: 200, body: {} }
  const res: FakeRes = {
    status: (code) => {
      captured.status = code
      return res
    },
    json: (body) => {
      captured.body = body
      return res
    },
  }
  const req = { scope: { resolve: () => knex }, query, params }
  await handler(req as unknown as MedusaRequest, res as unknown as MedusaResponse)
  return captured
}

type ShelfBody = {
  enabled: boolean
  server_now: string
  deals: Array<{
    price_list_id: string
    offer_id: string
    ends_at: string
    ended: boolean
    remaining_ms: number
    amount_minor: number
    currency_code: string
  }>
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
  // The real tables the deal reads join against. Only the columns used.
  await client.query(`
    CREATE TABLE price_list (
      id text PRIMARY KEY, status text NOT NULL DEFAULT 'draft',
      starts_at timestamptz, ends_at timestamptz, deleted_at timestamptz);
    CREATE TABLE price_list_rule (
      id text PRIMARY KEY, price_list_id text NOT NULL,
      attribute text NOT NULL, deleted_at timestamptz);
    CREATE TABLE price (
      id text PRIMARY KEY, amount numeric NOT NULL, currency_code text NOT NULL,
      price_list_id text, deleted_at timestamptz);
    CREATE TABLE price_rule (
      id text PRIMARY KEY, price_id text NOT NULL, attribute text NOT NULL,
      value text NOT NULL, deleted_at timestamptz);
    CREATE TABLE offer (
      id text PRIMARY KEY, seller_id text NOT NULL, deleted_at timestamptz);
    CREATE TABLE seller (
      id text PRIMARY KEY, status text NOT NULL DEFAULT 'open',
      closed_from timestamptz, closed_to timestamptz, deleted_at timestamptz);
  `)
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
    "TRUNCATE price_list, price_list_rule, price, price_rule, offer, seller"
  )
  await client.query("UPDATE ubid_engagement_flag SET enabled = false")
  // The config is shared state too: a test that narrows the window must not
  // leave the next one reading a window it never asked for.
  await client.query(
    `UPDATE ubid_engagement_flag SET config = '{"window_hours": 48, "limit": 12}'::jsonb
      WHERE key = 'deals_ending_shelf'`
  )
  await mkSeller("sel_open")
})

describe("🔒 the countdown is the deal's real ends_at", () => {
  it("POSITIVE CONTROL: a genuine in-window deal appears with its exact end time", async () => {
    const ends = withMillis(6 * HOUR, 137)
    await mkGenuineDeal({ list: "pl_live", offer: "off_1", ends_at: ends })

    const now = new Date()
    const shelf = await dealsEndingSoon(knex, {
      currency_code: "php",
      window_hours: 48,
      limit: 12,
      now,
    })

    expect(shelf).toHaveLength(1)
    expect(shelf[0].price_list_id).toBe("pl_live")
    expect(shelf[0].offer_id).toBe("off_1")
    expect(shelf[0].ended).toBe(false)
    expect(shelf[0].amount_minor).toBe(70000)
    expect(shelf[0].currency_code).toBe("php")
    expect(shelf[0].ends_at.getTime()).toBe(ends.getTime())
  })

  it("🔑 equals the stored ends_at to the MILLISECOND, on the shelf and on the deal page", async () => {
    const ends = withMillis(3 * HOUR, 137)
    await mkGenuineDeal({ list: "pl_ms", offer: "off_ms", ends_at: ends })

    // The value as the database actually holds it, not as this test remembers it.
    const { rows } = await knex.raw(
      `SELECT ends_at FROM price_list WHERE id = 'pl_ms'`
    )
    const stored = rows[0].ends_at as Date
    expect(stored.getMilliseconds()).toBe(137)

    const [entry] = await dealsEndingSoon(knex, {
      currency_code: "php",
      window_hours: 48,
      limit: 12,
    })
    expect(entry.ends_at.getTime()).toBe(stored.getTime())
    expect(entry.ends_at.getMilliseconds()).toBe(137)

    const countdown = await dealCountdown(knex, "pl_ms")
    expect(countdown?.ends_at.getTime()).toBe(stored.getTime())
    expect(countdown?.ends_at.getMilliseconds()).toBe(137)
    // And the wire value keeps them: ISO-8601 carries milliseconds.
    expect(countdown?.ends_at.toISOString()).toMatch(/\.137Z$/)
  })

  it("🔑 remaining_ms is measured from the server's instant, not a duration", async () => {
    const now = new Date()
    const ends = new Date(now.getTime() + 90 * 60_000 + 137)
    await mkGenuineDeal({ list: "pl_rem", offer: "off_rem", ends_at: ends })

    const countdown = await dealCountdown(knex, "pl_rem", now)
    expect(countdown?.remaining_ms).toBe(ends.getTime() - now.getTime())
    expect(countdown?.remaining_ms).toBe(90 * 60_000 + 137)
  })

  it("🔑 reading twice returns the SAME end time — a restart would show a fresh one", async () => {
    const ends = withMillis(5 * HOUR, 137)
    await mkGenuineDeal({ list: "pl_twice", offer: "off_twice", ends_at: ends })

    const first = await dealCountdown(knex, "pl_twice")
    const second = await dealCountdown(knex, "pl_twice")
    expect(second?.ends_at.getTime()).toBe(first?.ends_at.getTime())

    const shelfA = await dealsEndingSoon(knex, { currency_code: "php" })
    const shelfB = await dealsEndingSoon(knex, { currency_code: "php" })
    expect(shelfB[0].ends_at.getTime()).toBe(shelfA[0].ends_at.getTime())
    expect(shelfB[0].ends_at.getTime()).toBe(ends.getTime())
    // The one number that would move if a timer restarted: the end instant.
    // remaining_ms may differ by the milliseconds the two reads took, and that
    // difference must only ever shrink.
    expect(shelfB[0].remaining_ms).toBeLessThanOrEqual(shelfA[0].remaining_ms)
  })
})

describe("🔒 an expired deal ends, and is never on the shelf", () => {
  it("🔑 reports ENDED with a zero — never negative — remaining time", async () => {
    const ends = withMillis(-2 * HOUR, 137)
    await mkGenuineDeal({ list: "pl_done", offer: "off_done", ends_at: ends })

    const countdown = await dealCountdown(knex, "pl_done")
    expect(countdown).not.toBeNull()
    expect(countdown?.ended).toBe(true)
    expect(countdown?.remaining_ms).toBe(0)
    // Still the real end time, so the page can say when it ended.
    expect(countdown?.ends_at.getTime()).toBe(ends.getTime())
  })

  it("🔑 is NEVER on the shelf, even beside a live deal", async () => {
    await mkGenuineDeal({
      list: "pl_gone",
      offer: "off_gone",
      ends_at: withMillis(-1 * HOUR, 137),
    })
    await mkGenuineDeal({
      list: "pl_here",
      offer: "off_here",
      ends_at: withMillis(4 * HOUR, 137),
    })

    const shelf = await dealsEndingSoon(knex, { currency_code: "php" })
    expect(shelf.map((d) => d.price_list_id)).toEqual(["pl_here"])
    expect(shelf.every((d) => d.ended === false)).toBe(true)
  })

  it("🔑 an expired deal demoted to draft by the sweeper still reports ENDED", async () => {
    // `sweepExpiredPriceLists` sets status = 'draft' once a window closes. A
    // deal that ended must not become a 404 a storefront papers over.
    await mkGenuineDeal({
      list: "pl_swept",
      offer: "off_swept",
      ends_at: withMillis(-3 * HOUR, 137),
      status: "draft",
    })
    const countdown = await dealCountdown(knex, "pl_swept")
    expect(countdown?.ended).toBe(true)
    expect(await dealsEndingSoon(knex, { currency_code: "php" })).toEqual([])
  })
})

describe("🔒 only deals that are actually public", () => {
  it("🔑 a DRAFT deal is excluded from the shelf and has no countdown", async () => {
    await mkGenuineDeal({
      list: "pl_draft",
      offer: "off_draft",
      ends_at: withMillis(6 * HOUR, 137),
      status: "draft",
    })
    expect(await dealsEndingSoon(knex, { currency_code: "php" })).toEqual([])
    expect(await dealCountdown(knex, "pl_draft")).toBeNull()
  })

  it("🔑 a NOT-YET-STARTED deal is excluded from the shelf and has no countdown", async () => {
    await mkGenuineDeal({
      list: "pl_future",
      offer: "off_future",
      ends_at: withMillis(10 * HOUR, 137),
      starts_at: new Date(Date.now() + 2 * HOUR),
    })
    expect(await dealsEndingSoon(knex, { currency_code: "php" })).toEqual([])
    expect(await dealCountdown(knex, "pl_future")).toBeNull()
  })

  it("a soft-deleted list has no countdown at all", async () => {
    await mkGenuineDeal({
      list: "pl_del",
      offer: "off_del",
      ends_at: withMillis(6 * HOUR, 137),
    })
    await knex.raw(`UPDATE price_list SET deleted_at = now() WHERE id = 'pl_del'`)
    expect(await dealCountdown(knex, "pl_del")).toBeNull()
    expect(await dealsEndingSoon(knex, { currency_code: "php" })).toEqual([])
  })

  it("a list with no end time has no countdown — there is nothing to count to", async () => {
    await mkGenuineDeal({
      list: "pl_open",
      offer: "off_open",
      ends_at: null as unknown as Date,
    })
    expect(await dealCountdown(knex, "pl_open")).toBeNull()
  })

  it("an unknown id has no countdown", async () => {
    expect(await dealCountdown(knex, "pl_nope")).toBeNull()
  })
})

describe("🔒 the shelf matches what the public price reader honours", () => {
  it("🔑 a BUYER-SCOPED list never reaches the shelf", async () => {
    await mkGenuineDeal({
      list: "pl_scoped",
      offer: "off_scoped",
      ends_at: withMillis(6 * HOUR, 137),
    })
    await knex.raw(
      `INSERT INTO price_list_rule (id, price_list_id, attribute)
       VALUES ('plr_1', 'pl_scoped', 'customer_group_id')`
    )
    expect(await dealsEndingSoon(knex, { currency_code: "php" })).toEqual([])
    expect(await dealCountdown(knex, "pl_scoped")).toBeNull()
  })

  it("🔑 a 'deal' DEARER than the base price never reaches the shelf", async () => {
    // The reader answers BASE for this offer, so no buyer is ever given this
    // list's price. A shelf advertising its countdown would be advertising
    // nothing.
    await mkGenuineDeal({
      list: "pl_dear",
      offer: "off_dear",
      ends_at: withMillis(6 * HOUR, 137),
      base: 1000,
      promo: 1200,
    })
    expect(await dealsEndingSoon(knex, { currency_code: "php" })).toEqual([])
  })

  it("🔑 when two deals cover one offer, only the one the reader returns appears", async () => {
    const soon = withMillis(2 * HOUR, 137)
    const later = withMillis(20 * HOUR, 251)
    await mkGenuineDeal({
      list: "pl_shallow",
      offer: "off_two",
      ends_at: soon,
      base: 1000,
      promo: 900,
    })
    await mkList("pl_deep", "active", later)
    await mkPrice("p_promo_deep", "off_two", 500, "pl_deep")

    const shelf = await dealsEndingSoon(knex, { currency_code: "php" })
    // pl_shallow ends sooner, but ₱500 is the price a buyer is given, so the
    // only honest countdown is the deeper deal's.
    expect(shelf.map((d) => d.price_list_id)).toEqual(["pl_deep"])
    expect(shelf[0].amount_minor).toBe(50000)
    expect(shelf[0].ends_at.getTime()).toBe(later.getTime())
  })

  it("a suspended seller's deal never reaches the shelf", async () => {
    await mkSeller("sel_shut", "suspended")
    await mkGenuineDeal({
      list: "pl_shut",
      offer: "off_shut",
      ends_at: withMillis(6 * HOUR, 137),
      seller: "sel_shut",
    })
    expect(await dealsEndingSoon(knex, { currency_code: "php" })).toEqual([])
  })

  it("a deal priced in another currency is not shown in this one", async () => {
    await mkOffer("off_eur")
    await mkList("pl_eur", "active", withMillis(6 * HOUR, 137))
    await mkPrice("p_base_eur", "off_eur", 1000, null, "eur")
    await mkPrice("p_promo_eur", "off_eur", 700, "pl_eur", "eur")

    expect(await dealsEndingSoon(knex, { currency_code: "php" })).toEqual([])
    expect(
      (await dealsEndingSoon(knex, { currency_code: "eur" })).map((d) => d.price_list_id)
    ).toEqual(["pl_eur"])
  })
})

describe("🔒 the window and the limit are the server's decision", () => {
  it("orders soonest first", async () => {
    await mkGenuineDeal({ list: "pl_c", offer: "off_c", ends_at: withMillis(30 * HOUR, 137) })
    await mkGenuineDeal({ list: "pl_a", offer: "off_a", ends_at: withMillis(2 * HOUR, 137) })
    await mkGenuineDeal({ list: "pl_b", offer: "off_b", ends_at: withMillis(9 * HOUR, 137) })

    const shelf = await dealsEndingSoon(knex, { currency_code: "php" })
    expect(shelf.map((d) => d.price_list_id)).toEqual(["pl_a", "pl_b", "pl_c"])
  })

  it("excludes a deal ending beyond the window", async () => {
    await mkGenuineDeal({ list: "pl_far", offer: "off_far", ends_at: withMillis(60 * HOUR, 137) })
    expect(await dealsEndingSoon(knex, { currency_code: "php", window_hours: 48 })).toEqual([])
    expect(
      await dealsEndingSoon(knex, { currency_code: "php", window_hours: 72 })
    ).toHaveLength(1)
  })

  it("honours the limit", async () => {
    for (let i = 0; i < 4; i++) {
      await mkGenuineDeal({
        list: `pl_n${i}`,
        offer: `off_n${i}`,
        ends_at: withMillis((i + 1) * HOUR, 137),
      })
    }
    expect(await dealsEndingSoon(knex, { currency_code: "php", limit: 2 })).toHaveLength(2)
  })
})

describe("🔒 flags fail closed", () => {
  it("the shelf flag is off by default, with the documented defaults", async () => {
    const settings = await shelfSettings(knex)
    expect(settings.enabled).toBe(false)
    expect(settings.window_hours).toBe(48)
    expect(settings.limit).toBe(12)
  })

  it("🔑 FLAG OFF returns no deals, even with a genuine in-window deal present", async () => {
    await mkGenuineDeal({
      list: "pl_hidden",
      offer: "off_hidden",
      ends_at: withMillis(6 * HOUR, 137),
    })
    const out = await callRoute(shelfRoute, { currency_code: "php" })
    const body = out.body as unknown as ShelfBody
    expect(out.status).toBe(200)
    expect(body.enabled).toBe(false)
    expect(body.deals).toEqual([])
  })

  it("🔑 FLAG OFF means no countdown either", async () => {
    await mkGenuineDeal({
      list: "pl_hidden2",
      offer: "off_hidden2",
      ends_at: withMillis(6 * HOUR, 137),
    })
    const out = await callRoute(countdownRoute, {}, { id: "pl_hidden2" })
    expect(out.status).toBe(200)
    expect(out.body.enabled).toBe(false)
    expect(out.body.countdown).toBeNull()
  })

  it("a config window narrower than the default is honoured", async () => {
    await setFlag("deals_ending_shelf", true, { window_hours: 3, limit: 12 })
    await mkGenuineDeal({ list: "pl_in", offer: "off_in", ends_at: withMillis(1 * HOUR, 137) })
    await mkGenuineDeal({ list: "pl_out", offer: "off_out", ends_at: withMillis(6 * HOUR, 137) })

    const out = await callRoute(shelfRoute, { currency_code: "php" })
    const body = out.body as unknown as ShelfBody
    expect(body.window_hours).toBe(3)
    expect(body.deals.map((d) => d.price_list_id)).toEqual(["pl_in"])
  })
})

describe("the routes", () => {
  it("🔑 the shelf returns server_now so a skewed client counts on uBid's clock", async () => {
    await setFlag("deals_ending_shelf", true)
    const ends = withMillis(6 * HOUR, 137)
    await mkGenuineDeal({ list: "pl_route", offer: "off_route", ends_at: ends })

    const out = await callRoute(shelfRoute, { currency_code: "PHP" })
    const body = out.body as unknown as ShelfBody
    expect(out.status).toBe(200)
    expect(body.enabled).toBe(true)
    expect(Number.isNaN(Date.parse(body.server_now))).toBe(false)
    expect(body.deals).toHaveLength(1)
    expect(body.deals[0].ends_at).toBe(ends.toISOString())
    expect(body.deals[0].currency_code).toBe("php")
    // The remaining time the response states agrees with the two instants it
    // also states, so a client needs no clock of its own.
    const derived = Date.parse(body.deals[0].ends_at) - Date.parse(body.server_now)
    expect(Math.abs(derived - body.deals[0].remaining_ms)).toBeLessThanOrEqual(1)
  })

  it("the shelf refuses to guess a currency", async () => {
    await setFlag("deals_ending_shelf", true)
    const out = await callRoute(shelfRoute, {})
    expect(out.status).toBe(400)
  })

  it("the countdown route returns the exact end time and an ended flag", async () => {
    await setFlag("deal_countdown", true)
    const ends = withMillis(-1 * HOUR, 137)
    await mkGenuineDeal({ list: "pl_cd", offer: "off_cd", ends_at: ends })

    const out = await callRoute(countdownRoute, {}, { id: "pl_cd" })
    const countdown = out.body.countdown as {
      ends_at: string
      ended: boolean
      remaining_ms: number
    }
    expect(out.status).toBe(200)
    expect(countdown.ends_at).toBe(ends.toISOString())
    expect(countdown.ended).toBe(true)
    expect(countdown.remaining_ms).toBe(0)
  })

  it("the countdown route 404s for a deal that is not public", async () => {
    await setFlag("deal_countdown", true)
    await mkGenuineDeal({
      list: "pl_404",
      offer: "off_404",
      ends_at: withMillis(6 * HOUR, 137),
      status: "draft",
    })
    expect((await callRoute(countdownRoute, {}, { id: "pl_404" })).status).toBe(404)
    expect((await callRoute(countdownRoute, {}, { id: "nope" })).status).toBe(404)
  })
})
