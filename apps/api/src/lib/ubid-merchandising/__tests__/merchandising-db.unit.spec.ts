/**
 * Merchandising price resolution, against a real PostgreSQL.
 *
 * The claims under test: an expired deal never prices anything; a buyer-scoped
 * price never reaches a public surface; and a strikethrough exists only when
 * C-12 history backs it.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import {
  displayPriceFor, effectivePriceFor, expiredButActiveLists, sweepExpiredPriceLists,
} from "../index"
import {
  REFERENCE_WINDOW_DAYS, establishBaseline, substantiateDiscount,
} from "../../ubid-price-history"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_merch_test_${Date.now()}`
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
  CREATE TABLE price (
    id text PRIMARY KEY, title text, price_set_id text, currency_code text NOT NULL,
    amount numeric, min_quantity numeric, max_quantity numeric,
    rules_count integer DEFAULT 0, price_list_id text,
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

let seq = 0
const addPrice = async (
  offer: string, amount: number, opts: { list?: string | null; cur?: string } = {}
) => {
  const id = `price_${++seq}`
  await client.query(
    `INSERT INTO price (id, currency_code, amount, price_list_id) VALUES ($1,$2,$3,$4)`,
    [id, opts.cur ?? "php", amount, opts.list ?? null])
  await client.query(
    `INSERT INTO price_rule (id, price_id, attribute, value) VALUES ($1,$2,'offer_id',$3)`,
    [`pr_${seq}`, id, offer])
  return id
}

const addList = (id: string, opts: { status?: string; starts?: string | null; ends?: string | null }) =>
  client.query(
    `INSERT INTO price_list (id, title, status, type, starts_at, ends_at)
     VALUES ($1,$1,$2,'sale',$3,$4)`,
    [id, opts.status ?? "active", opts.starts ?? null, opts.ends ?? null])

beforeAll(async () => {
  const a = conn("postgres"); await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`); await a.end()
  client = conn(DB); await client.connect()
  await client.query(SCHEMA)
  await client.query(fs.readFileSync(path.join(MIGRATIONS, "2026-09-04-ubid-price-history.sql"), "utf8"))
}, 60000)

afterAll(async () => {
  if (client) await client.end()
  const a = conn("postgres"); await a.connect()
  await a.query(`DROP DATABASE IF EXISTS "${DB}"`); await a.end()
}, 60000)

beforeEach(async () => {
  await client.query("DELETE FROM price_rule")
  await client.query("DELETE FROM price")
  await client.query("DELETE FROM price_list_rule")
  await client.query("DELETE FROM price_list")
  await client.query("ALTER TABLE ubid_price_history DISABLE TRIGGER ubid_ph_no_delete")
  await client.query("DELETE FROM ubid_price_history")
  await client.query("ALTER TABLE ubid_price_history ENABLE TRIGGER ubid_ph_no_delete")
})

describe("effective price — what any buyer would pay", () => {
  it("is the base price when nothing else applies", async () => {
    await addPrice("offer_a", 1999)
    const e = await effectivePriceFor(knex, "offer_a", "php")
    expect(e!.amount_minor).toBe(199900)
    expect(e!.source).toBe("BASE")
  })

  it("prefers a live promotion below the base", async () => {
    await addPrice("offer_b", 1999)
    await addList("plist_live", { ends: new Date(Date.now() + 3600000).toISOString() })
    await addPrice("offer_b", 1499, { list: "plist_live" })
    const e = await effectivePriceFor(knex, "offer_b", "php")
    expect(e!.amount_minor).toBe(149900)
    expect(e!.source).toBe("PROMOTION")
    expect(e!.price_list_id).toBe("plist_live")
  })

  it("🔑 IGNORES an EXPIRED deal even though its status is still 'active'", async () => {
    // The known defect the Flash Deals design names, and the exact shape of the
    // six rows sitting in production right now.
    await addPrice("offer_c", 1999)
    await addList("plist_expired", {
      status: "active",
      starts: new Date(Date.now() - 7200000).toISOString(),
      ends: new Date(Date.now() - 3600000).toISOString(),
    })
    await addPrice("offer_c", 999, { list: "plist_expired" })
    const e = await effectivePriceFor(knex, "offer_c", "php")
    expect(e!.amount_minor).toBe(199900)
    expect(e!.source).toBe("BASE")
  })

  it("ignores a deal that has not started yet", async () => {
    await addPrice("offer_d", 1999)
    await addList("plist_future", { starts: new Date(Date.now() + 3600000).toISOString() })
    await addPrice("offer_d", 999, { list: "plist_future" })
    expect((await effectivePriceFor(knex, "offer_d", "php"))!.source).toBe("BASE")
  })

  it("🔑 NEVER surfaces a buyer-scoped price publicly", async () => {
    // A list carrying rules belongs to somebody — a negotiated entitlement, a
    // customer group. Leaking it would show one buyer another's private deal.
    await addPrice("offer_e", 1999)
    await addList("plist_private", { ends: new Date(Date.now() + 3600000).toISOString() })
    await addPrice("offer_e", 500, { list: "plist_private" })
    await client.query(
      `INSERT INTO price_list_rule (id, price_list_id) VALUES ('plr_1','plist_private')`)
    const e = await effectivePriceFor(knex, "offer_e", "php")
    expect(e!.amount_minor).toBe(199900)
    expect(e!.source).toBe("BASE")
  })

  it("ignores a DRAFT deal, however live its window", async () => {
    // A draft is a deal the seller has not published. Applying it would price
    // an offer from a promotion nobody has agreed to run yet.
    await addPrice("offer_draft", 1999)
    await addList("plist_draft", {
      status: "draft", ends: new Date(Date.now() + 3600000).toISOString(),
    })
    await addPrice("offer_draft", 799, { list: "plist_draft" })
    const e = await effectivePriceFor(knex, "offer_draft", "php")
    expect(e!.amount_minor).toBe(199900)
    expect(e!.source).toBe("BASE")
  })

  it("ignores a 'deal' that is DEARER than the base price", async () => {
    // A promotion above the base is not a promotion. Applying it would raise
    // the price and still present it as an offer.
    await addPrice("offer_dear", 1000)
    await addList("plist_dear", { ends: new Date(Date.now() + 3600000).toISOString() })
    await addPrice("offer_dear", 1800, { list: "plist_dear" })
    const e = await effectivePriceFor(knex, "offer_dear", "php")
    expect(e!.amount_minor).toBe(100000)
    expect(e!.source).toBe("BASE")
  })

  it("does not cross currencies", async () => {
    await addPrice("offer_f", 1999, { cur: "php" })
    await addPrice("offer_f", 40, { cur: "eur" })
    expect((await effectivePriceFor(knex, "offer_f", "eur"))!.amount_minor).toBe(4000)
    expect((await effectivePriceFor(knex, "offer_f", "php"))!.amount_minor).toBe(199900)
  })

  it("answers for a POINT IN TIME, not just now", async () => {
    await addPrice("offer_g", 1999)
    const past = new Date(Date.now() - 7200000)
    await addList("plist_then", {
      starts: new Date(Date.now() - 10800000).toISOString(),
      ends: new Date(Date.now() - 3600000).toISOString(),
    })
    await addPrice("offer_g", 1200, { list: "plist_then" })
    // Now: expired, so base.
    expect((await effectivePriceFor(knex, "offer_g", "php"))!.source).toBe("BASE")
    // Two hours ago: the deal was live, and this is what the storefront showed.
    const then = await effectivePriceFor(knex, "offer_g", "php", past)
    expect(then!.source).toBe("PROMOTION")
    expect(then!.amount_minor).toBe(120000)
  })

  it("returns null for an offer with no price at all", async () => {
    expect(await effectivePriceFor(knex, "offer_none", "php")).toBeNull()
  })
})

describe("display price — a strikethrough only when history backs it", () => {
  it("shows was/now after a REAL recorded price drop", async () => {
    const id = await addPrice("offer_h", 1999)
    await client.query(`UPDATE price SET amount = 1499 WHERE id = $1`, [id])
    const d = await displayPriceFor(knex, "offer_h", "php")
    expect(d!.now_minor).toBe(149900)
    expect(d!.was_minor).toBe(199900)
    expect(d!.discount_pct).toBe(25)
  })

  it("🔑 shows NO strikethrough when only a BASELINE exists", async () => {
    // A price that has merely been recorded, never observed changing, cannot
    // support "was" — this is the Temu-style claim we refuse to fake.
    await client.query(`ALTER TABLE price DISABLE TRIGGER ubid_price_recorder_ins`)
    await addPrice("offer_i", 1999)
    await client.query(`ALTER TABLE price ENABLE TRIGGER ubid_price_recorder_ins`)
    await establishBaseline(knex)
    const d = await displayPriceFor(knex, "offer_i", "php")
    expect(d!.now_minor).toBe(199900)
    expect(d!.was_minor).toBeUndefined()
    expect(d!.unsubstantiated_reason).toMatch(/BASELINE/)
  })

  it("shows no strikethrough when the price only ever went UP", async () => {
    const id = await addPrice("offer_j", 1000)
    await client.query(`UPDATE price SET amount = 1400 WHERE id = $1`, [id])
    const d = await displayPriceFor(knex, "offer_j", "php")
    expect(d!.was_minor).toBeUndefined()
    expect(d!.unsubstantiated_reason).toMatch(/no discount/)
  })

  it("compares the LIVE PROMO price against recorded base history", async () => {
    // The buyer's question is "what would I normally pay", so the "was" is the
    // base price's story, not the promotional row's. And of the two base prices
    // in the window it is the LOWER one — 1800 is what this buyer would pay
    // with the deal gone, so "was 2000" would quote a price the seller has
    // already abandoned.
    const base = await addPrice("offer_k", 2000)
    await client.query(`UPDATE price SET amount = 1800 WHERE id = $1`, [base])
    await addList("plist_k", { ends: new Date(Date.now() + 3600000).toISOString() })
    await addPrice("offer_k", 900, { list: "plist_k" })
    const d = await displayPriceFor(knex, "offer_k", "php")
    expect(d!.source).toBe("PROMOTION")
    expect(d!.now_minor).toBe(90000)
    expect(d!.was_minor).toBe(180000)
    expect(d!.discount_pct).toBe(50)
  })

  it("🔑 REFUSES the raise-then-deal attack end to end", async () => {
    // The C-9 attack, through the shapes the shipped routes produce: base at
    // 2000, raised to 9000 for one round trip, dropped back, then a flash deal
    // a peso under base. Advertised "was 9000, −77%" before the reference rule
    // changed. The spike is not the lowest price above the deal, and the real
    // reference (2000) leaves nothing to claim.
    const base = await addPrice("offer_attack", 2000)
    await client.query(`UPDATE price SET amount = 9000 WHERE id = $1`, [base])
    await client.query(`UPDATE price SET amount = 2000 WHERE id = $1`, [base])
    await addList("plist_attack", { ends: new Date(Date.now() + 3600000).toISOString() })
    await addPrice("offer_attack", 1999, { list: "plist_attack" })

    const d = await displayPriceFor(knex, "offer_attack", "php")
    expect(d!.source).toBe("PROMOTION")
    expect(d!.now_minor).toBe(199900)
    expect(d!.was_minor).toBeUndefined()
    expect(d!.discount_pct).toBeUndefined()
  })

  it("🔑 a spike cannot inflate a REAL discount either", async () => {
    // Same history, a deal that genuinely undercuts the base. The "was" is the
    // price the seller actually held (2000), never the 9000 spike.
    const base = await addPrice("offer_spike", 2000)
    await client.query(`UPDATE price SET amount = 9000 WHERE id = $1`, [base])
    await client.query(`UPDATE price SET amount = 2000 WHERE id = $1`, [base])
    await addList("plist_spike", { ends: new Date(Date.now() + 3600000).toISOString() })
    await addPrice("offer_spike", 1000, { list: "plist_spike" })

    const d = await displayPriceFor(knex, "offer_spike", "php")
    expect(d!.was_minor).toBe(200000)
    expect(d!.discount_pct).toBe(50)
  })

  it("a long-standing higher price still substantiates a deal", async () => {
    // The lane has to keep working: one price, held, then discounted.
    await addPrice("offer_honest", 1999)
    await addList("plist_honest", { ends: new Date(Date.now() + 3600000).toISOString() })
    await addPrice("offer_honest", 999, { list: "plist_honest" })

    const d = await displayPriceFor(knex, "offer_honest", "php")
    expect(d!.was_minor).toBe(199900)
    expect(d!.discount_pct).toBe(50)
  })

  it("🔑 a BASELINE never backs a 'was', even with observed changes beside it", async () => {
    // The guard used to fire only when the window held nothing BUT a baseline,
    // so one real change let the baseline back the claim. Here the baseline
    // (2000) is the lowest amount above the deal price and would be chosen by a
    // plain window minimum; the lowest OBSERVED price above it is 2500.
    await client.query(`ALTER TABLE price DISABLE TRIGGER ubid_price_recorder_ins`)
    const base = await addPrice("offer_bl", 2000)
    await client.query(`ALTER TABLE price ENABLE TRIGGER ubid_price_recorder_ins`)
    await establishBaseline(knex)
    await client.query(`UPDATE price SET amount = 3000 WHERE id = $1`, [base])
    await client.query(`UPDATE price SET amount = 2500 WHERE id = $1`, [base])
    await addList("plist_bl", { ends: new Date(Date.now() + 3600000).toISOString() })
    await addPrice("offer_bl", 1000, { list: "plist_bl" })

    const d = await displayPriceFor(knex, "offer_bl", "php")
    expect(d!.was_minor).toBe(250000)
    expect(d!.was_minor).not.toBe(200000)
    expect(d!.discount_pct).toBe(60)
  })

  it("🔑 the percentage is substantiateDiscount's VERBATIM, on a fraction that exposes a second rule", async () => {
    // Every other case in this file lands on a whole percentage, where the
    // guard's floor and any re-derivation agree — so none of them can tell
    // whether the number came from the guard or from a second calculation
    // beside it. 3000 → 1900 is 36.666…%: the guard floors it to 36, and any
    // rounding rule written here would publish 37 — a percentage a buyer
    // cannot reproduce from the two prices shown, and a percentage overstated
    // in the direction that matters to a regulator.
    const id = await addPrice("offer_frac", 3000)
    await client.query(`UPDATE price SET amount = 1900 WHERE id = $1`, [id])

    const d = await displayPriceFor(knex, "offer_frac", "php")
    expect(d!.was_minor).toBe(300000)
    expect(d!.now_minor).toBe(190000)
    expect(d!.discount_pct).toBe(36)
    expect(d!.discount_pct).not.toBe(37)

    // And it is literally the guard's own number, not a matching one.
    const guard = await substantiateDiscount(
      knex,
      id,
      190000,
      new Date(Date.now() - REFERENCE_WINDOW_DAYS * 86400000)
    )
    expect(d!.discount_pct).toBe(guard.discount_pct)
    expect(d!.was_minor).toBe(guard.was_minor)
  })

  it("🔑 a PROMO row's own history is never the 'was' — the base price's is", async () => {
    // The "was" answers "what would I normally pay", which is the BASE price's
    // story. A promotional row has a history of its own, and it is exactly the
    // history a seller controls freely: open a sale list high, cut it, and the
    // list's own first price becomes a "was" nobody was ever charged as a
    // normal price. With no base price there is no story to tell, and the
    // honest answer is the reason — not a percentage drawn from the deal's
    // own opening number.
    await addList("plist_promo_only", {
      ends: new Date(Date.now() + 3600000).toISOString(),
    })
    const promo = await addPrice("offer_po", 2000, { list: "plist_promo_only" })
    await client.query(`UPDATE price SET amount = 1000 WHERE id = $1`, [promo])

    const d = await displayPriceFor(knex, "offer_po", "php")
    // The price itself still resolves — this is not an empty answer.
    expect(d!.source).toBe("PROMOTION")
    expect(d!.now_minor).toBe(100000)
    // But no claim is attached to it.
    expect(d!.was_minor).toBeUndefined()
    expect(d!.discount_pct).toBeUndefined()
    expect(d!.unsubstantiated_reason).toBe("no base price to draw history from")
  })

  it("🔑 prices the effective price it was HANDED, not one it re-reads", async () => {
    // The route resolves the effective price itself (it needs price_list_id),
    // then asked for a display price, which resolved it again at its own `now`.
    // Two reads of one thing: the list and end time came from the first, the
    // "was" and percentage from the second. Handing the price in makes them one
    // read. Proven by handing in a price the second read could not produce —
    // the promo list is expired, so a re-read would answer BASE 2000.
    const base = await addPrice("offer_thread", 2000)
    await client.query(`UPDATE price SET amount = 1800 WHERE id = $1`, [base])
    await addList("plist_thread", {
      starts: new Date(Date.now() - 7200000).toISOString(),
      ends: new Date(Date.now() - 3600000).toISOString(),
    })
    await addPrice("offer_thread", 900, { list: "plist_thread" })

    const past = new Date(Date.now() - 5400000)
    const effective = await effectivePriceFor(knex, "offer_thread", "php", past)
    expect(effective!.source).toBe("PROMOTION")

    const d = await displayPriceFor(knex, "offer_thread", "php", { effective })
    expect(d!.source).toBe("PROMOTION")
    expect(d!.now_minor).toBe(90000)
    // Substantiated against the price handed in (900), not a re-read (1800).
    expect(d!.was_minor).toBe(180000)
    expect(d!.discount_pct).toBe(50)

    // Without it, the same call re-reads and answers for today instead.
    const reread = await displayPriceFor(knex, "offer_thread", "php")
    expect(reread!.source).toBe("BASE")
    expect(reread!.now_minor).toBe(180000)
  })

  it("answers for a past instant when given `at`", async () => {
    await addPrice("offer_at", 2000)
    await addList("plist_at", {
      starts: new Date(Date.now() - 10800000).toISOString(),
      ends: new Date(Date.now() - 3600000).toISOString(),
    })
    await addPrice("offer_at", 1000, { list: "plist_at" })
    expect((await displayPriceFor(knex, "offer_at", "php"))!.source).toBe("BASE")
    const then = await displayPriceFor(knex, "offer_at", "php", {
      at: new Date(Date.now() - 7200000),
    })
    expect(then!.source).toBe("PROMOTION")
    expect(then!.now_minor).toBe(100000)
  })

  it("carries the deal's end time so a countdown is not invented", async () => {
    await addPrice("offer_l", 2000)
    const ends = new Date(Date.now() + 3600000)
    await addList("plist_l", { ends: ends.toISOString() })
    await addPrice("offer_l", 1500, { list: "plist_l" })
    const d = await displayPriceFor(knex, "offer_l", "php")
    expect(d!.ends_at).not.toBeNull()
    expect(Math.abs(d!.ends_at!.getTime() - ends.getTime())).toBeLessThan(1000)
  })
})

describe("the expired-but-active defect", () => {
  it("detects a list whose window closed while status stayed active", async () => {
    await addList("plist_stale", { ends: new Date(Date.now() - 3600000).toISOString() })
    await addList("plist_fine", { ends: new Date(Date.now() + 3600000).toISOString() })
    const stale = await expiredButActiveLists(knex)
    expect(stale.map((s) => s.id)).toEqual(["plist_stale"])
  })

  it("sweeps only the genuinely expired ones", async () => {
    await addList("plist_x", { ends: new Date(Date.now() - 3600000).toISOString() })
    await addList("plist_y", { ends: new Date(Date.now() + 3600000).toISOString() })
    await addList("plist_z", { ends: null })
    const r = await sweepExpiredPriceLists(knex)
    expect(r.swept).toEqual(["plist_x"])
    const { rows } = await knex.raw(`SELECT id, status FROM price_list ORDER BY id`)
    expect(rows.find((x: any) => x.id === "plist_x").status).toBe("draft")
    expect(rows.find((x: any) => x.id === "plist_y").status).toBe("active")
    // A list with no end date is open-ended, not expired.
    expect(rows.find((x: any) => x.id === "plist_z").status).toBe("active")
  })

  it("is idempotent, and the detector agrees afterwards", async () => {
    await addList("plist_w", { ends: new Date(Date.now() - 3600000).toISOString() })
    const first = await sweepExpiredPriceLists(knex)
    expect(first.swept).toEqual(["plist_w"])
    const second = await sweepExpiredPriceLists(knex)
    // A second pass must find nothing left to see, not merely nothing left to
    // demote: "swept is empty" alone would also pass if it had re-demoted.
    expect(second.swept).toEqual([])
    expect(second.expired).toEqual([])
    expect(second.undemoted).toEqual([])
    expect(await expiredButActiveLists(knex)).toEqual([])
  })

  it("🔑 reports what it saw and what it swept as ONE set", async () => {
    // The job logs its health from this. If detection and demotion could
    // disagree, `undemoted` is where that shows up — and nothing else may put
    // an entry there.
    await addList("plist_s1", { ends: new Date(Date.now() - 7200000).toISOString() })
    await addList("plist_s2", { ends: new Date(Date.now() - 3600000).toISOString() })
    await addList("plist_s3", { ends: new Date(Date.now() + 3600000).toISOString() })
    const r = await sweepExpiredPriceLists(knex)
    expect(r.swept).toEqual(["plist_s1", "plist_s2"])
    expect(r.expired.map((e) => e.id)).toEqual(["plist_s1", "plist_s2"])
    expect(r.undemoted).toEqual([])
    expect(r.expired[0].ends_at instanceof Date).toBe(true)
  })

  it("🔑 two concurrent workers cannot make each other look defective", async () => {
    // Medusa v2 schedules a cron on EVERY worker. The sweep used to detect and
    // demote in two statements, so worker B detected the list A had just
    // demoted, found its own sweep empty, and logged a "detected but NOT
    // demoted" defect for a race that harmed nothing. Detection and demotion
    // are one statement now: B sees nothing rather than a false alarm.
    await addList("plist_race", { ends: new Date(Date.now() - 3600000).toISOString() })

    const other = conn(DB)
    await other.connect()
    const otherKnex = {
      raw: async (sql: string, binds: Record<string, unknown> = {}) => {
        const names: string[] = []
        const text = sql.replace(/(?<!:):(\w+)/g, (_m, name) => {
          names.push(name)
          return `$${names.length}`
        })
        const res = await other.query(text, names.map((n) => binds[n]))
        return { rows: res.rows }
      },
    }

    try {
      const [a, b] = await Promise.all([
        sweepExpiredPriceLists(knex),
        sweepExpiredPriceLists(otherKnex),
      ])
      // Exactly one worker demotes it; the loser sees an empty window.
      expect(a.swept.length + b.swept.length).toBe(1)
      // 🔑 The assertion that matters: neither worker reports a defect.
      expect(a.undemoted).toEqual([])
      expect(b.undemoted).toEqual([])
      const loser = a.swept.length ? b : a
      expect(loser.expired).toEqual([])
      const { rows } = await knex.raw(`SELECT status FROM price_list WHERE id = 'plist_race'`)
      expect(rows[0].status).toBe("draft")
    } finally {
      await other.end()
    }
  })

  it("sweeping does not change what a buyer pays — the window already did", async () => {
    // Defence in depth: the price was already correct before the sweep, which
    // is what makes the sweep safe to run against production.
    await addPrice("offer_m", 1999)
    await addList("plist_m", {
      starts: new Date(Date.now() - 7200000).toISOString(),
      ends: new Date(Date.now() - 3600000).toISOString(),
    })
    await addPrice("offer_m", 500, { list: "plist_m" })
    const before = await effectivePriceFor(knex, "offer_m", "php")
    await sweepExpiredPriceLists(knex)
    const after = await effectivePriceFor(knex, "offer_m", "php")
    expect(before!.amount_minor).toBe(199900)
    expect(after!.amount_minor).toBe(199900)
  })
})
