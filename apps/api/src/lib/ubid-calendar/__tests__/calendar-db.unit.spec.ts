/**
 * ⛔⛔ NOT RUN. This file was written but NOT executed — the build host is
 * shared and four other agents held the CPU budget, so no test, build or Medusa
 * boot was started by the agent that wrote it. The supervisor runs it. Nothing
 * below has ever passed, and nothing below should be reported as passing until
 * it has.
 *
 *   cd apps/api && bun run test:unit -- src/lib/ubid-calendar
 *
 * ⛔ NOTHING IS SENT BY THIS SUITE. It exercises the DECISION layer only.
 * `claimDueDealStarts` decides and claims; no notification sink is constructed,
 * no provider, credential or message renderer is touched, and this lane imports
 * none. That split exists precisely so these rules can be proved against a real
 * database without a message leaving the building.
 *
 * Phase 4 · the flash-deal calendar, "notify me when it starts", and the
 * seller's conversion view, against a real PostgreSQL.
 *
 * 🚨 THE HARNESS IS BUILT FROM THE LIVE SCHEMA, NOT FROM THE QUERIES.
 * Three features shipped dead today because their harness created only the
 * tables and columns their joins happened to name, so a query that was wrong
 * against production passed against the test database and its `catch` returned
 * 0. The order tables below are therefore declared the way the live database
 * declares them, and the two traps are named explicitly:
 *
 *   · quantity and the order link live on `order_item` — `item_id`,
 *     `order_id`, `version`, `quantity` — and the link table's column is
 *     `order_line_item_id`, NOT `line_item_id` on `order_line_item`. A test
 *     below asserts that shape directly, so a harness drifting back to the
 *     invented schema fails loudly rather than silently.
 *   · `pg` returns a Date for timestamptz and stringifying it DROPS the
 *     milliseconds. Several assertions compare exact ISO strings carrying
 *     non-zero milliseconds, which is the only way that regression shows up.
 *
 * The claims under test are mostly negative — a deal with no start time has no
 * entry, a deal that never starts never notifies, a withdrawn buyer hears
 * nothing, a broken read is null and not zero, one seller cannot see another's
 * numbers — and the POSITIVE CONTROLS are there to prove the silence is the
 * rules working rather than the readers never working at all.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import * as calendarLane from "../index"
import {
  calendarSettings,
  dealCalendar,
  dealCalendarEntry,
  phaseAt,
  runningDeals,
  serialiseEntry,
  upcomingDeals,
} from "../calendar"
import {
  DealStartSubscriptionRejected,
  cancelDealStart,
  claimDealStart,
  claimsForDealStart,
  dealStartSubscriptionsForCustomer,
  dueDealStartSubscriptions,
  subscribeDealStart,
} from "../repo"
import {
  claimDueDealStarts,
  dealStartAlertFor,
  dealStartDedupeKey,
} from "../notify"
import {
  DealConversionRejected,
  sellerDealConversion,
  sellerDealConversions,
  unitsSoldForSellerOffers,
} from "../conversion"
import { setOptOut } from "../../ubid-alerts/repo"
import type { DealStartRecipient } from "../types"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_calendar_test_${Date.now()}`
let client: Client

const conn = (database: string) =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })

/** The same named-bind shim the rest of the uBid DB suites use. */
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
 * The Medusa/Mercur tables these reads join against, in the shape the LIVE
 * database declares them. The NOT NULLs are kept deliberately — `price_list`'s
 * `title` and `description`, `price.price_set_id`, `offer.variant_id` are
 * exactly the columns a hand-rolled harness forgets.
 */
const SCHEMA = `
  CREATE TABLE price (
    id text PRIMARY KEY, title text, price_set_id text NOT NULL,
    currency_code text NOT NULL, raw_amount jsonb NOT NULL,
    rules_count integer DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
    price_list_id text, amount numeric NOT NULL,
    min_quantity numeric, max_quantity numeric);
  CREATE TABLE price_rule (
    id text PRIMARY KEY, value text NOT NULL, priority integer NOT NULL DEFAULT 0,
    price_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
    attribute text NOT NULL DEFAULT '', operator text NOT NULL DEFAULT 'eq');
  CREATE TABLE price_list (
    id text PRIMARY KEY, status text NOT NULL DEFAULT 'draft',
    starts_at timestamptz, ends_at timestamptz, rules_count integer DEFAULT 0,
    title text NOT NULL, description text NOT NULL, type text NOT NULL DEFAULT 'sale',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
    metadata jsonb,
    CONSTRAINT price_list_status_check CHECK (status IN ('active','draft')),
    CONSTRAINT price_list_type_check CHECK (type IN ('sale','override')));
  CREATE TABLE price_list_rule (
    id text PRIMARY KEY, price_list_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
    value jsonb, attribute text NOT NULL DEFAULT '');
  CREATE TABLE pricing_price_list_seller_seller (
    price_list_id varchar(255) NOT NULL, seller_id varchar(255) NOT NULL,
    id varchar(255) NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
    PRIMARY KEY (price_list_id, seller_id));
  CREATE TABLE seller (
    id text PRIMARY KEY, name text, status text NOT NULL DEFAULT 'open',
    closed_from timestamptz, closed_to timestamptz, deleted_at timestamptz);
  CREATE TABLE product (
    id text PRIMARY KEY, title text, deleted_at timestamptz);
  CREATE TABLE offer (
    id text PRIMARY KEY, seller_id text NOT NULL, variant_id text NOT NULL,
    product_id text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz);
  CREATE TABLE customer (
    id text PRIMARY KEY, email text, deleted_at timestamptz);

  -- 🚨 THE ORDER TABLES, AS THE LIVE SCHEMA DECLARES THEM.
  -- quantity and the order link are on order_item (item_id / order_id /
  -- version / quantity); the link table's column is order_line_item_id.
  -- An invented "order_line_item.line_item_id" is how three dead features
  -- shipped today: the join threw, the catch returned 0, and 20 tests passed.
  CREATE TABLE "order" (
    id text PRIMARY KEY, version integer NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    canceled_at timestamptz, deleted_at timestamptz);
  CREATE TABLE order_item (
    id text PRIMARY KEY, item_id text NOT NULL, order_id text NOT NULL,
    version integer NOT NULL DEFAULT 1, quantity numeric NOT NULL DEFAULT 0);
  CREATE TABLE order_order_line_item_offer_offer (
    id text PRIMARY KEY, order_line_item_id text NOT NULL, offer_id text NOT NULL,
    deleted_at timestamptz);`

const CURRENCY = "php"
const SELLER_A = "sel_a"
const SELLER_B = "sel_b"
const BUYER = "cus_watcher"
const BUYER_EMAIL = "watcher@example.test"

let seq = 0
const id = (prefix: string) => `${prefix}_${++seq}`

/**
 * A pinned instant. Every phase assertion is made against an explicit `now`
 * rather than the wall clock, because a suite whose verdicts depend on how long
 * it took to run is a suite that proves nothing about a boundary.
 */
const NOW = new Date("2027-01-05T12:00:00.000Z")
const at = (ms: number) => new Date(NOW.getTime() + ms)
const HOUR = 3600_000

const seedActors = async () => {
  await client.query(
    `INSERT INTO seller (id, name, status) VALUES ($1,'Seller A','open'), ($2,'Seller B','open')`,
    [SELLER_A, SELLER_B]
  )
  await client.query(`INSERT INTO customer (id, email) VALUES ($1,$2)`, [BUYER, BUYER_EMAIL])
}

/** A real offer on a real product, belonging to one seller. */
const anOffer = async (seller_id: string, title = "A thing"): Promise<string> => {
  const product_id = id("prod")
  const offer_id = id("offer")
  await client.query(`INSERT INTO product (id, title) VALUES ($1,$2)`, [product_id, title])
  await client.query(
    `INSERT INTO offer (id, seller_id, variant_id, product_id) VALUES ($1,$2,$3,$4)`,
    [offer_id, seller_id, id("variant"), product_id]
  )
  return offer_id
}

interface DealOpts {
  seller?: string
  offer?: string
  offers?: string[]
  starts_at: Date | null
  ends_at: Date | null
  status?: "active" | "draft"
  buyer_scoped?: boolean
  deleted?: boolean
  /** Omit the ownership link, as a generic (non-C-9) price list would. */
  unowned?: boolean
}

/**
 * A deal exactly as C-9's `createFlashDeal` writes one: a `price_list` with both
 * instants, one `price` per offer in the offer's own currency, a `price_rule`
 * naming the offer, and the `pricing_price_list_seller_seller` ownership link.
 */
const aDeal = async (opts: DealOpts): Promise<string> => {
  const seller = opts.seller ?? SELLER_A
  const offers = opts.offers ?? [opts.offer ?? (await anOffer(seller))]
  const price_list_id = id("plist")
  await client.query(
    `INSERT INTO price_list (id, status, starts_at, ends_at, title, description, deleted_at)
     VALUES ($1,$2,$3,$4,$5,'',$6)`,
    [
      price_list_id,
      opts.status ?? "active",
      opts.starts_at,
      opts.ends_at,
      `Deal ${price_list_id}`,
      opts.deleted ? NOW : null,
    ]
  )
  for (const offer_id of offers) {
    const price_id = id("price")
    await client.query(
      `INSERT INTO price (id, price_set_id, currency_code, amount, raw_amount, rules_count, price_list_id)
       VALUES ($1,$2,$3,$4, jsonb_build_object('value','10','precision',20), 1, $5)`,
      [price_id, `pset_${offer_id}`, CURRENCY, 10, price_list_id]
    )
    await client.query(
      `INSERT INTO price_rule (id, price_id, attribute, value) VALUES ($1,$2,'offer_id',$3)`,
      [id("prule"), price_id, offer_id]
    )
  }
  if (!opts.unowned) {
    await client.query(
      `INSERT INTO pricing_price_list_seller_seller (id, price_list_id, seller_id)
       VALUES ($1,$2,$3)`,
      [id("pllink"), price_list_id, seller]
    )
  }
  if (opts.buyer_scoped) {
    await client.query(
      `INSERT INTO price_list_rule (id, price_list_id, attribute, value)
       VALUES ($1,$2,'customer_group_id','["cg_vip"]'::jsonb)`,
      [id("plrule"), price_list_id]
    )
  }
  return price_list_id
}

interface OrderOpts {
  canceled?: boolean
  deleted?: boolean
  /** The order's own version. */
  version?: number
  /** The order_item's version — set differently to prove the join checks it. */
  item_version?: number
  /** Soft-delete the offer link row. */
  link_deleted?: boolean
}

/** A real order of `quantity` units of one offer at a real instant. */
const anOrder = async (
  offer_id: string,
  quantity: number,
  created_at: Date,
  opts: OrderOpts = {}
): Promise<string> => {
  const order_id = id("order")
  // The line item id. It is `order_item.item_id` AND the link table's
  // `order_line_item_id` — that is the join the live schema actually has.
  const line_item_id = id("oli")
  await client.query(
    `INSERT INTO "order" (id, version, created_at, canceled_at, deleted_at)
     VALUES ($1,$2,$3,$4,$5)`,
    [
      order_id,
      opts.version ?? 1,
      created_at,
      opts.canceled ? created_at : null,
      opts.deleted ? created_at : null,
    ]
  )
  await client.query(
    `INSERT INTO order_item (id, item_id, order_id, version, quantity)
     VALUES ($1,$2,$3,$4,$5)`,
    [id("oitem"), line_item_id, order_id, opts.item_version ?? opts.version ?? 1, quantity]
  )
  await client.query(
    `INSERT INTO order_order_line_item_offer_offer (id, order_line_item_id, offer_id, deleted_at)
     VALUES ($1,$2,$3,$4)`,
    [id("olink"), line_item_id, offer_id, opts.link_deleted ? created_at : null]
  )
  return order_id
}

const enableFlag = (key: string, config: Record<string, unknown> = {}) =>
  client.query(
    `UPDATE ubid_engagement_flag
        SET enabled = true, config = COALESCE(config, '{}'::jsonb) || $2::jsonb
      WHERE key = $1`,
    [key, JSON.stringify(config)]
  )

/** The shape `dealStartAlertFor` takes directly. */
const recipientFor = async (subscription_id: string): Promise<DealStartRecipient> => {
  const { rows } = await client.query(
    `SELECT s.*, c.email
       FROM ubid_deal_start_subscription s
       LEFT JOIN customer c ON c.id = s.customer_id
      WHERE s.id = $1`,
    [subscription_id]
  )
  const row = rows[0]
  return {
    id: row.id,
    customer_id: row.customer_id,
    price_list_id: row.price_list_id,
    created_at: row.created_at,
    cancelled_at: row.cancelled_at,
    email: row.email,
  }
}

/** Subscribe the way the route does: the SERVER decides the phase. */
const watchStart = async (price_list_id: string, now = NOW, customer_id = BUYER) =>
  subscribeDealStart(
    knex,
    { customer_id, price_list_id },
    await dealCalendarEntry(knex, price_list_id, now)
  )

/** Run a block with one table renamed away, so the read it needs throws. */
const withTableHidden = async (table: string, fn: () => Promise<void>) => {
  await client.query(`ALTER TABLE ${table} RENAME TO ${table}_hidden`)
  try {
    await fn()
  } finally {
    await client.query(`ALTER TABLE ${table}_hidden RENAME TO ${table}`)
  }
}

beforeAll(async () => {
  const a = conn("postgres")
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()
  client = conn(DB)
  await client.connect()
  await client.query(SCHEMA)
  for (const file of [
    // The flag table first; both migrations below refuse to apply without it.
    "2026-12-25-ubid-engagement.sql",
    // The opt-out this lane reads lives in the alerts migration, on purpose —
    // a buyer who withdrew from uBid's alerts has withdrawn from these too.
    "2026-12-25-ubid-alerts.sql",
    "2026-12-25-ubid-deal-calendar.sql",
  ]) {
    await client.query(fs.readFileSync(path.join(MIGRATIONS, file), "utf8"))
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
  // TRUNCATE rather than DELETE: the claim table's append-only trigger is a
  // BEFORE DELETE FOR EACH ROW, which TRUNCATE does not fire.
  await client.query(
    `TRUNCATE ubid_deal_start_notification, ubid_deal_start_subscription`
  )
  await client.query(`TRUNCATE ubid_alert_preference`)
  await client.query(
    `TRUNCATE price_rule, price, price_list_rule, price_list,
              pricing_price_list_seller_seller, offer, product, seller, customer,
              "order", order_item, order_order_line_item_offer_offer`
  )
  await client.query(`UPDATE ubid_engagement_flag SET enabled = false`)
  await seedActors()
})

// ───────────────────────────────────────────────────────────────────────────
describe("🚨 the harness matches the LIVE order schema", () => {
  it("quantity and the order link are on order_item, and the link column is order_line_item_id", async () => {
    const cols = async (table: string) => {
      const { rows } = await client.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_name = $1 ORDER BY column_name`,
        [table]
      )
      return rows.map((r) => r.column_name as string)
    }
    expect(await cols("order_item")).toEqual(
      expect.arrayContaining(["item_id", "order_id", "version", "quantity"])
    )
    expect(await cols("order_order_line_item_offer_offer")).toEqual(
      expect.arrayContaining(["order_line_item_id", "offer_id"])
    )
    // ⛔ The invented shape that made three features ship dead. If either of
    // these ever becomes true, the harness has drifted and every "N sold"
    // assertion in this file is worthless.
    expect(await cols("order_order_line_item_offer_offer")).not.toContain("line_item_id")
    const { rows } = await client.query(
      `SELECT to_regclass('public.order_line_item') AS t`
    )
    expect(rows[0].t).toBeNull()
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("🔑 the phase is the server's, from the stored instants", () => {
  it("decides UPCOMING, RUNNING and ENDED from two instants and a clock", () => {
    expect(phaseAt(at(HOUR), at(2 * HOUR), NOW)).toBe("UPCOMING")
    expect(phaseAt(at(-HOUR), at(HOUR), NOW)).toBe("RUNNING")
    expect(phaseAt(at(-2 * HOUR), at(-HOUR), NOW)).toBe("ENDED")
  })

  it("treats the boundaries as the server states them — started at starts_at, over at ends_at", () => {
    // Exactly at starts_at the deal is on. Exactly at ends_at it is over: a
    // deal is not live during the instant it closes.
    expect(phaseAt(NOW, at(HOUR), NOW)).toBe("RUNNING")
    expect(phaseAt(at(-HOUR), NOW, NOW)).toBe("ENDED")
  })

  it("a window that closes before it opens reads as ENDED, never as perpetually upcoming", () => {
    expect(phaseAt(at(HOUR), at(-HOUR), NOW)).toBe("ENDED")
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("the calendar — upcoming, running and ended", () => {
  it("🔑 POSITIVE CONTROL: a genuine upcoming deal appears with its EXACT start time", async () => {
    const offer = await anOffer(SELLER_A)
    // Non-zero milliseconds, deliberately: this is the assertion that catches a
    // timestamptz stringified through `String(row.starts_at)`.
    const starts_at = new Date("2027-01-05T18:30:00.137Z")
    const ends_at = new Date("2027-01-05T22:45:00.009Z")
    const deal = await aDeal({ offer, starts_at, ends_at })

    const upcoming = await upcomingDeals(knex, { now: NOW })
    expect(upcoming).toHaveLength(1)
    expect(upcoming[0].price_list_id).toBe(deal)
    expect(upcoming[0].phase).toBe("UPCOMING")
    expect(upcoming[0].offer_ids).toEqual([offer])
    // Exact, to the millisecond, both ways.
    expect(upcoming[0].starts_at.toISOString()).toBe("2027-01-05T18:30:00.137Z")
    expect(upcoming[0].ends_at.toISOString()).toBe("2027-01-05T22:45:00.009Z")
    expect(upcoming[0].starts_in_ms).toBe(starts_at.getTime() - NOW.getTime())
    expect(upcoming[0].ends_in_ms).toBe(ends_at.getTime() - NOW.getTime())

    // And the same deal, through the single-deal reader.
    const entry = await dealCalendarEntry(knex, deal, NOW)
    expect(entry?.starts_at.toISOString()).toBe("2027-01-05T18:30:00.137Z")
    expect(entry?.phase).toBe("UPCOMING")
  })

  it("🔑 millisecond precision survives the whole round trip to the wire", async () => {
    const deal = await aDeal({
      starts_at: new Date("2027-01-06T01:02:03.456Z"),
      ends_at: new Date("2027-01-06T04:05:06.789Z"),
    })
    const entry = await dealCalendarEntry(knex, deal, NOW)
    const wire = serialiseEntry(entry!)
    expect(wire.starts_at).toBe("2027-01-06T01:02:03.456Z")
    expect(wire.ends_at).toBe("2027-01-06T04:05:06.789Z")
    // 456ms is the whole point: a dropped millisecond here is a duplicate
    // "it's starting now" email later, because the dedupe key is built from it.
    expect(wire.starts_at.endsWith(".456Z")).toBe(true)
  })

  it("a running deal is RUNNING, and is listed by its own ends_at", async () => {
    const offer = await anOffer(SELLER_A)
    const deal = await aDeal({ offer, starts_at: at(-HOUR), ends_at: at(3 * HOUR) })

    const running = await runningDeals(knex, { now: NOW })
    expect(running.map((e) => e.price_list_id)).toEqual([deal])
    expect(running[0].phase).toBe("RUNNING")
    expect(running[0].ends_in_ms).toBe(3 * HOUR)
    // Started already, so there is nothing left to count down to.
    expect(running[0].starts_in_ms).toBe(0)
    expect(await upcomingDeals(knex, { now: NOW })).toEqual([])
  })

  it("an ended deal is ENDED, and is on neither list", async () => {
    const deal = await aDeal({ starts_at: at(-3 * HOUR), ends_at: at(-HOUR) })
    const entry = await dealCalendarEntry(knex, deal, NOW)
    expect(entry?.phase).toBe("ENDED")
    // Zero, never negative. A negative countdown is how a client renders a
    // finished deal backwards.
    expect(entry?.ends_in_ms).toBe(0)
    expect(entry?.starts_in_ms).toBe(0)
    expect(await upcomingDeals(knex, { now: NOW })).toEqual([])
    expect(await runningDeals(knex, { now: NOW })).toEqual([])
  })

  it("an ended deal demoted to draft by the sweeper is STILL reported as ended", async () => {
    // The price-list sweeper demotes expired lists. A demoted deal is still a
    // deal that ended, and a product page must render "deal ended" rather than
    // a 404 the storefront would paper over with a fresh countdown.
    const deal = await aDeal({
      starts_at: at(-3 * HOUR),
      ends_at: at(-HOUR),
      status: "draft",
    })
    const entry = await dealCalendarEntry(knex, deal, NOW)
    expect(entry?.phase).toBe("ENDED")
  })

  it("🔑 a deal with NO start time has no calendar entry", async () => {
    const deal = await aDeal({ starts_at: null, ends_at: at(2 * HOUR) })
    expect(await dealCalendarEntry(knex, deal, NOW)).toBeNull()
    // Not on the running list either, even though its end time is real and
    // inside the horizon: there is no position for it on a calendar.
    expect(await runningDeals(knex, { now: NOW })).toEqual([])
    expect(await upcomingDeals(knex, { now: NOW })).toEqual([])
  })

  it("🔑 a deal with NO end time has no calendar entry", async () => {
    const deal = await aDeal({ starts_at: at(2 * HOUR), ends_at: null })
    expect(await dealCalendarEntry(knex, deal, NOW)).toBeNull()
    expect(await upcomingDeals(knex, { now: NOW })).toEqual([])
    expect(await runningDeals(knex, { now: NOW })).toEqual([])
  })

  it("a deal with neither instant has no calendar entry", async () => {
    const deal = await aDeal({ starts_at: null, ends_at: null })
    expect(await dealCalendarEntry(knex, deal, NOW)).toBeNull()
  })

  it("an unpublished draft that has not started is not announced", async () => {
    const deal = await aDeal({
      starts_at: at(2 * HOUR),
      ends_at: at(5 * HOUR),
      status: "draft",
    })
    expect(await dealCalendarEntry(knex, deal, NOW)).toBeNull()
    expect(await upcomingDeals(knex, { now: NOW })).toEqual([])
  })

  it("a buyer-scoped deal has no public calendar entry", async () => {
    // price_list_rule rows make a list apply to SOME customers.
    // `effectivePriceFor` refuses such a list, so announcing its start to
    // everyone would promise a deal most buyers would never be given.
    const deal = await aDeal({
      starts_at: at(2 * HOUR),
      ends_at: at(5 * HOUR),
      buyer_scoped: true,
    })
    expect(await dealCalendarEntry(knex, deal, NOW)).toBeNull()
    expect(await upcomingDeals(knex, { now: NOW })).toEqual([])
  })

  it("a deleted deal has no calendar entry", async () => {
    const deal = await aDeal({
      starts_at: at(2 * HOUR),
      ends_at: at(5 * HOUR),
      deleted: true,
    })
    expect(await dealCalendarEntry(knex, deal, NOW)).toBeNull()
  })

  it("a closed seller's deal has no calendar entry", async () => {
    const offer = await anOffer(SELLER_B)
    const deal = await aDeal({
      seller: SELLER_B,
      offer,
      starts_at: at(2 * HOUR),
      ends_at: at(5 * HOUR),
    })
    await client.query(`UPDATE seller SET status = 'suspended' WHERE id = $1`, [SELLER_B])
    expect(await dealCalendarEntry(knex, deal, NOW)).toBeNull()
    expect(await upcomingDeals(knex, { now: NOW })).toEqual([])
  })

  it("orders upcoming by starts_at and running by ends_at, soonest first", async () => {
    const later = await aDeal({ starts_at: at(5 * HOUR), ends_at: at(9 * HOUR) })
    const sooner = await aDeal({ starts_at: at(2 * HOUR), ends_at: at(9 * HOUR) })
    const endsLast = await aDeal({ starts_at: at(-HOUR), ends_at: at(8 * HOUR) })
    const endsFirst = await aDeal({ starts_at: at(-HOUR), ends_at: at(2 * HOUR) })

    const calendar = await dealCalendar(knex, { now: NOW })
    expect(calendar.upcoming.map((e) => e.price_list_id)).toEqual([sooner, later])
    expect(calendar.running.map((e) => e.price_list_id)).toEqual([endsFirst, endsLast])
    expect(calendar.server_now).toBe(NOW)
  })

  it("respects the horizon — a deal starting beyond window_hours is not yet on the calendar", async () => {
    await aDeal({ starts_at: at(100 * HOUR), ends_at: at(110 * HOUR) })
    expect(await upcomingDeals(knex, { window_hours: 48, now: NOW })).toEqual([])
    expect(await upcomingDeals(knex, { window_hours: 24 * 7, now: NOW })).toHaveLength(1)
  })

  it("a deal pricing several offers is ONE entry carrying all of them", async () => {
    const a = await anOffer(SELLER_A, "one")
    const b = await anOffer(SELLER_A, "two")
    await aDeal({ offers: [a, b], starts_at: at(2 * HOUR), ends_at: at(5 * HOUR) })
    const upcoming = await upcomingDeals(knex, { now: NOW })
    expect(upcoming).toHaveLength(1)
    expect([...upcoming[0].offer_ids].sort()).toEqual([a, b].sort())
  })

  it("⛔ the entry carries NO duration, and nothing a client could restart a timer from", async () => {
    const deal = await aDeal({ starts_at: at(2 * HOUR), ends_at: at(5 * HOUR) })
    const wire = serialiseEntry((await dealCalendarEntry(knex, deal, NOW))!)
    expect(Object.keys(wire).sort()).toEqual(
      [
        "ends_at",
        "ends_in_ms",
        "offer_ids",
        "phase",
        "price_list_id",
        "starts_at",
        "starts_in_ms",
      ].sort()
    )
    // Asked twice, the same two instants. A deal cannot be made to begin again.
    const again = serialiseEntry((await dealCalendarEntry(knex, deal, at(HOUR)))!)
    expect(again.starts_at).toBe(wire.starts_at)
    expect(again.ends_at).toBe(wire.ends_at)
  })

  it("🔒 the calendar flag fails closed — default off, and an unreadable flag is off", async () => {
    expect((await calendarSettings(knex)).enabled).toBe(false)
    await enableFlag("deal_calendar", { window_hours: 72, limit: 5 })
    const on = await calendarSettings(knex)
    expect(on.enabled).toBe(true)
    expect(on.window_hours).toBe(72)
    expect(on.limit).toBe(5)
    await withTableHidden("ubid_engagement_flag", async () => {
      expect((await calendarSettings(knex)).enabled).toBe(false)
    })
  })

  it("a zero limit or a zero horizon yields nothing rather than everything", async () => {
    await aDeal({ starts_at: at(2 * HOUR), ends_at: at(5 * HOUR) })
    expect(await upcomingDeals(knex, { limit: 0, now: NOW })).toEqual([])
    expect(await upcomingDeals(knex, { window_hours: 0, now: NOW })).toEqual([])
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("⛔ notify me when it starts — and NOTHING is sent", () => {
  it("this lane exports no delivery of any kind", () => {
    // Structural, and deliberately blunt: the moment a `deliverDealStarts`
    // appears here, the decision layer has stopped being provable without a
    // provider.
    const exported = Object.keys(calendarLane)
    expect(exported.filter((k) => /deliver|send|mail|notifyNow/i.test(k))).toEqual([])
    expect(exported).toContain("claimDueDealStarts")
  })

  it("the dedupe key names the deal's own start instant, to the millisecond", () => {
    const key = dealStartDedupeKey("dstart_x", new Date("2027-01-05T18:30:00.137Z"))
    expect(key).toBe("ubid-deal-start:dstart_x:2027-01-05T18:30:00.137Z")
  })

  it("🔑 A DEAL THAT NEVER STARTS NEVER NOTIFIES — however many passes run", async () => {
    await enableFlag("deal_start_alerts")
    const deal = await aDeal({ starts_at: at(48 * HOUR), ends_at: at(52 * HOUR) })
    const sub = await watchStart(deal)

    // Pass after pass, right up to the instant before it opens.
    for (const t of [NOW, at(HOUR), at(24 * HOUR), at(48 * HOUR - 1)]) {
      const run = await claimDueDealStarts(knex, t)
      expect(run.claimed).toEqual([])
      expect(run.skipped).toEqual([
        { subscription_id: sub.id, price_list_id: deal, reason: "not_started" },
      ])
    }

    // The seller never publishes it: the window is withdrawn entirely.
    await client.query(`UPDATE price_list SET starts_at = NULL WHERE id = $1`, [deal])
    const after = await claimDueDealStarts(knex, at(72 * HOUR))
    expect(after.claimed).toEqual([])
    expect(after.skipped[0].reason).toBe("deal_unavailable")

    // ⛔ The whole claim of this test: not one row, ever.
    expect(await claimsForDealStart(knex, sub.id)).toEqual([])
  })

  it("🔑 POSITIVE CONTROL: a deal that GENUINELY starts is claimed once, keyed to its real start", async () => {
    await enableFlag("deal_start_alerts")
    const starts_at = new Date("2027-01-05T18:30:00.137Z")
    const ends_at = new Date("2027-01-05T22:45:00.009Z")
    const offer = await anOffer(SELLER_A)
    const deal = await aDeal({ offer, starts_at, ends_at })
    const sub = await watchStart(deal)

    // Before: nothing.
    expect((await claimDueDealStarts(knex, NOW)).claimed).toEqual([])

    // The instant it opens.
    const run = await claimDueDealStarts(knex, starts_at)
    expect(run.claimed).toHaveLength(1)
    const alert = run.claimed[0]
    expect(alert.alert_type).toBe("DEAL_STARTED")
    expect(alert.price_list_id).toBe(deal)
    expect(alert.customer_id).toBe(BUYER)
    expect(alert.to).toBe(BUYER_EMAIL)
    expect(alert.offer_ids).toEqual([offer])
    // `started_at` is the DEAL's instant, not the pass's clock.
    expect(alert.started_at.toISOString()).toBe("2027-01-05T18:30:00.137Z")
    expect(alert.ends_at.toISOString()).toBe("2027-01-05T22:45:00.009Z")
    expect(alert.dedupe_key).toBe(
      `ubid-deal-start:${sub.id}:2027-01-05T18:30:00.137Z`
    )

    // The row records WHICH start was announced, with its milliseconds intact.
    const claims = await claimsForDealStart(knex, sub.id)
    expect(claims).toHaveLength(1)
    expect(new Date(claims[0].started_at as string).toISOString()).toBe(
      "2027-01-05T18:30:00.137Z"
    )
  })

  it("🔑 one start, one claim — sixty passes during a live deal say it once", async () => {
    await enableFlag("deal_start_alerts")
    const deal = await aDeal({ starts_at: at(-HOUR), ends_at: at(3 * HOUR) })
    const sub = await subscribeDealStart(
      knex,
      { customer_id: BUYER, price_list_id: deal },
      // Subscribed while it was still upcoming; evaluated now that it is on.
      { ...(await dealCalendarEntry(knex, deal, at(-2 * HOUR)))!, phase: "UPCOMING" }
    )

    const first = await claimDueDealStarts(knex, NOW)
    expect(first.claimed).toHaveLength(1)

    for (const t of [at(1), at(60_000), at(HOUR)]) {
      const again = await claimDueDealStarts(knex, t)
      expect(again.claimed).toEqual([])
    }
    expect(await claimsForDealStart(knex, sub.id)).toHaveLength(1)
  })

  it("a second worker racing the same start loses the insert and stays quiet", async () => {
    await enableFlag("deal_start_alerts")
    const deal = await aDeal({ starts_at: at(-HOUR), ends_at: at(3 * HOUR) })
    const sub = await subscribeDealStart(
      knex,
      { customer_id: BUYER, price_list_id: deal },
      { ...(await dealCalendarEntry(knex, deal, at(-2 * HOUR)))!, phase: "UPCOMING" }
    )
    const decision = await dealStartAlertFor(knex, await recipientFor(sub.id), NOW)
    expect(decision.alert).not.toBeNull()

    // The same decision, claimed twice. The database settles it, not the code.
    expect(await claimDealStart(knex, decision.alert!)).toBe(true)
    expect(await claimDealStart(knex, decision.alert!)).toBe(false)
    expect(await claimsForDealStart(knex, sub.id)).toHaveLength(1)
  })

  it("🔑 a rescheduled window cannot tell the same buyer about a SECOND start", async () => {
    await enableFlag("deal_start_alerts")
    const deal = await aDeal({ starts_at: at(-HOUR), ends_at: at(3 * HOUR) })
    const sub = await subscribeDealStart(
      knex,
      { customer_id: BUYER, price_list_id: deal },
      { ...(await dealCalendarEntry(knex, deal, at(-2 * HOUR)))!, phase: "UPCOMING" }
    )
    expect((await claimDueDealStarts(knex, NOW)).claimed).toHaveLength(1)

    // The seller moves the window. A fresh start instant means a fresh dedupe
    // key, so only the once-per-subscription unique stands between this buyer
    // and a second "your deal has started".
    await client.query(
      `UPDATE price_list SET starts_at = $2, ends_at = $3 WHERE id = $1`,
      [deal, at(4 * HOUR), at(8 * HOUR)]
    )
    const run = await claimDueDealStarts(knex, at(5 * HOUR))
    expect(run.claimed).toEqual([])
    expect(await claimsForDealStart(knex, sub.id)).toHaveLength(1)

    // And directly, so the DDL itself is what is being proved.
    const decision = await dealStartAlertFor(knex, await recipientFor(sub.id), at(5 * HOUR))
    await expect(claimDealStart(knex, decision.alert!)).rejects.toThrow()
  })

  it("🔑 the opt-out is read BEFORE any evaluation, and nothing is claimed", async () => {
    await enableFlag("deal_start_alerts")
    const deal = await aDeal({ starts_at: at(-HOUR), ends_at: at(3 * HOUR) })
    const sub = await subscribeDealStart(
      knex,
      { customer_id: BUYER, price_list_id: deal },
      { ...(await dealCalendarEntry(knex, deal, at(-2 * HOUR)))!, phase: "UPCOMING" }
    )
    await setOptOut(knex, BUYER, true)

    const run = await claimDueDealStarts(knex, NOW)
    expect(run.claimed).toEqual([])
    expect(run.skipped).toEqual([
      { subscription_id: sub.id, price_list_id: deal, reason: "opted_out" },
    ])
    expect(await claimsForDealStart(knex, sub.id)).toEqual([])

    // Opting back in does not release a backlog, because none was written.
    await setOptOut(knex, BUYER, false)
    expect((await claimDueDealStarts(knex, NOW)).claimed).toHaveLength(1)
  })

  it("🔑 the opt-out FAILS CLOSED — an unreadable preference silences the pass", async () => {
    await enableFlag("deal_start_alerts")
    const deal = await aDeal({ starts_at: at(-HOUR), ends_at: at(3 * HOUR) })
    const sub = await subscribeDealStart(
      knex,
      { customer_id: BUYER, price_list_id: deal },
      { ...(await dealCalendarEntry(knex, deal, at(-2 * HOUR)))!, phase: "UPCOMING" }
    )

    await withTableHidden("ubid_alert_preference", async () => {
      const run = await claimDueDealStarts(knex, NOW)
      expect(run.claimed).toEqual([])
      expect(run.skipped[0].reason).toBe("opted_out")
      expect(await claimsForDealStart(knex, sub.id)).toEqual([])
    })
  })

  it("🔒 the flag off means no rows read and nothing claimed", async () => {
    const deal = await aDeal({ starts_at: at(-HOUR), ends_at: at(3 * HOUR) })
    const sub = await subscribeDealStart(
      knex,
      { customer_id: BUYER, price_list_id: deal },
      { ...(await dealCalendarEntry(knex, deal, at(-2 * HOUR)))!, phase: "UPCOMING" }
    )
    const run = await claimDueDealStarts(knex, NOW)
    expect(run.claimed).toEqual([])
    // Not even recorded as skipped: a disabled surface is absent, not quiet.
    expect(run.skipped).toEqual([])
    expect(await claimsForDealStart(knex, sub.id)).toEqual([])
  })

  it("a cancelled watch is never evaluated again", async () => {
    await enableFlag("deal_start_alerts")
    const deal = await aDeal({ starts_at: at(HOUR), ends_at: at(4 * HOUR) })
    const sub = await watchStart(deal)
    expect(await cancelDealStart(knex, BUYER, sub.id)).toBe(true)
    // Idempotent: cancelling twice is cancelled.
    expect(await cancelDealStart(knex, BUYER, sub.id)).toBe(false)
    expect(await dueDealStartSubscriptions(knex, 100)).toEqual([])
    expect((await claimDueDealStarts(knex, at(2 * HOUR))).claimed).toEqual([])
  })

  it("🔒 one buyer cannot cancel another buyer's watch", async () => {
    await client.query(`INSERT INTO customer (id, email) VALUES ('cus_other','o@example.test')`)
    const deal = await aDeal({ starts_at: at(HOUR), ends_at: at(4 * HOUR) })
    const sub = await watchStart(deal)
    expect(await cancelDealStart(knex, "cus_other", sub.id)).toBe(false)
    expect(await dealStartSubscriptionsForCustomer(knex, BUYER)).toHaveLength(1)
  })

  it("a watch with no reachable address is reported, not silently dropped", async () => {
    await enableFlag("deal_start_alerts")
    const deal = await aDeal({ starts_at: at(-HOUR), ends_at: at(3 * HOUR) })
    const sub = await subscribeDealStart(
      knex,
      { customer_id: BUYER, price_list_id: deal },
      { ...(await dealCalendarEntry(knex, deal, at(-2 * HOUR)))!, phase: "UPCOMING" }
    )
    await client.query(`UPDATE customer SET email = NULL WHERE id = $1`, [BUYER])
    const run = await claimDueDealStarts(knex, NOW)
    expect(run.claimed).toEqual([])
    expect(run.skipped).toEqual([
      { subscription_id: sub.id, price_list_id: deal, reason: "unaddressable" },
    ])
  })

  it("a deal that has ENDED announces nothing, even to a watch taken before it ran", async () => {
    await enableFlag("deal_start_alerts")
    const deal = await aDeal({ starts_at: at(HOUR), ends_at: at(2 * HOUR) })
    const sub = await watchStart(deal)
    // Nobody ran the pass while it was on. Telling a buyer "it has started"
    // after it is over sends them to a page that says "deal ended".
    const run = await claimDueDealStarts(knex, at(3 * HOUR))
    expect(run.claimed).toEqual([])
    expect(run.skipped).toEqual([
      { subscription_id: sub.id, price_list_id: deal, reason: "already_ended" },
    ])
    expect(await claimsForDealStart(knex, sub.id)).toEqual([])
  })

  it("the claim table is append-only — the DATABASE refuses update and delete", async () => {
    await enableFlag("deal_start_alerts")
    const deal = await aDeal({ starts_at: at(-HOUR), ends_at: at(3 * HOUR) })
    const sub = await subscribeDealStart(
      knex,
      { customer_id: BUYER, price_list_id: deal },
      { ...(await dealCalendarEntry(knex, deal, at(-2 * HOUR)))!, phase: "UPCOMING" }
    )
    await claimDueDealStarts(knex, NOW)
    await expect(
      knex.raw(`UPDATE ubid_deal_start_notification SET started_at = now() WHERE subscription_id = :s`, {
        s: sub.id,
      })
    ).rejects.toThrow(/append-only/)
    await expect(
      knex.raw(`DELETE FROM ubid_deal_start_notification WHERE subscription_id = :s`, { s: sub.id })
    ).rejects.toThrow(/append-only/)
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("subscribing — only to a deal that has a start still to come", () => {
  it("records one watch, and asking twice is asking once", async () => {
    const deal = await aDeal({ starts_at: at(2 * HOUR), ends_at: at(5 * HOUR) })
    const first = await watchStart(deal)
    const second = await watchStart(deal)
    expect(second.id).toBe(first.id)
    expect(await dealStartSubscriptionsForCustomer(knex, BUYER)).toHaveLength(1)
  })

  it("⛔ refuses a deal that has already started — there is nothing still to be told", async () => {
    const deal = await aDeal({ starts_at: at(-HOUR), ends_at: at(3 * HOUR) })
    await expect(watchStart(deal)).rejects.toThrow(DealStartSubscriptionRejected)
    await expect(watchStart(deal)).rejects.toThrow(/already started/)
  })

  it("⛔ refuses a deal that has ended", async () => {
    const deal = await aDeal({ starts_at: at(-3 * HOUR), ends_at: at(-HOUR) })
    await expect(watchStart(deal)).rejects.toThrow(/already ended/)
  })

  it("⛔ refuses a deal with no start time — a promise with no trigger is not a promise", async () => {
    const deal = await aDeal({ starts_at: null, ends_at: at(5 * HOUR) })
    await expect(watchStart(deal)).rejects.toThrow(/no scheduled deal/)
    expect(await dealStartSubscriptionsForCustomer(knex, BUYER)).toEqual([])
  })

  it("⛔ refuses a deal that does not exist, and a buyer-scoped one", async () => {
    await expect(watchStart("plist_nope")).rejects.toThrow(/no scheduled deal/)
    const scoped = await aDeal({
      starts_at: at(2 * HOUR),
      ends_at: at(5 * HOUR),
      buyer_scoped: true,
    })
    await expect(watchStart(scoped)).rejects.toThrow(/no scheduled deal/)
  })

  it("⛔ refuses a watch with no signed-in buyer", async () => {
    const deal = await aDeal({ starts_at: at(2 * HOUR), ends_at: at(5 * HOUR) })
    await expect(
      subscribeDealStart(
        knex,
        { customer_id: "", price_list_id: deal },
        await dealCalendarEntry(knex, deal, NOW)
      )
    ).rejects.toThrow(/signed-in buyer/)
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("🔒 seller-side conversion — real units, and only the seller's own", () => {
  /** A deal of seller A, open from NOW-2h to NOW+2h, on one offer. */
  const aLiveDealFor = async (seller: string) => {
    const offer = await anOffer(seller)
    const deal = await aDeal({
      seller,
      offer,
      starts_at: at(-2 * HOUR),
      ends_at: at(2 * HOUR),
    })
    return { offer, deal }
  }

  it("🔑 POSITIVE CONTROL: a real in-window sale is counted EXACTLY", async () => {
    const { offer, deal } = await aLiveDealFor(SELLER_A)
    await anOrder(offer, 2, at(-90 * 60_000))
    await anOrder(offer, 3, at(-30 * 60_000))
    // Before the deal opened: the baseline, not the window.
    await anOrder(offer, 7, at(-3 * HOUR))

    const c = await sellerDealConversion(knex, SELLER_A, deal, NOW)
    expect(c).not.toBeNull()
    expect(c!.measurable).toBe(true)
    expect(c!.read_failed).toBe(false)
    // 2 + 3, and not a unit more. If this is 0, the order join is broken again.
    expect(c!.units_in_window).toBe(5)
    expect(c!.units_before_window).toBe(7)
    expect(c!.phase).toBe("RUNNING")
    expect(c!.offer_ids).toEqual([offer])
  })

  it("the measured window stops at now, and the baseline is the EQUAL stretch before it", async () => {
    const { deal } = await aLiveDealFor(SELLER_A)
    const c = await sellerDealConversion(knex, SELLER_A, deal, NOW)
    expect(c!.window_from.toISOString()).toBe(at(-2 * HOUR).toISOString())
    // Not ends_at: two of the four hours have happened.
    expect(c!.window_to.toISOString()).toBe(NOW.toISOString())
    expect(c!.elapsed_ms).toBe(2 * HOUR)
    expect(c!.baseline_from.toISOString()).toBe(at(-4 * HOUR).toISOString())
    expect(c!.baseline_to.toISOString()).toBe(at(-2 * HOUR).toISOString())
  })

  it("an order on the boundary belongs to the window it opens, not the one it closes", async () => {
    const { offer, deal } = await aLiveDealFor(SELLER_A)
    // Exactly at starts_at: inside the window. [from, to) at both ends.
    await anOrder(offer, 4, at(-2 * HOUR))
    // Exactly at the window's close, i.e. `now`: not yet counted.
    await anOrder(offer, 9, NOW)
    const c = await sellerDealConversion(knex, SELLER_A, deal, NOW)
    expect(c!.units_in_window).toBe(4)
  })

  it("cancelled, deleted and unlinked orders are not units", async () => {
    const { offer, deal } = await aLiveDealFor(SELLER_A)
    await anOrder(offer, 5, at(-HOUR))
    await anOrder(offer, 100, at(-HOUR), { canceled: true })
    await anOrder(offer, 100, at(-HOUR), { deleted: true })
    await anOrder(offer, 100, at(-HOUR), { link_deleted: true })
    const c = await sellerDealConversion(knex, SELLER_A, deal, NOW)
    expect(c!.units_in_window).toBe(5)
  })

  it("an order_item from a superseded order version is not counted", async () => {
    // The join matches `o.version = oi.version`. An edited order leaves items
    // from the old version behind; counting them double-counts the sale.
    const { offer, deal } = await aLiveDealFor(SELLER_A)
    await anOrder(offer, 6, at(-HOUR), { version: 2, item_version: 2 })
    await anOrder(offer, 100, at(-HOUR), { version: 2, item_version: 1 })
    const c = await sellerDealConversion(knex, SELLER_A, deal, NOW)
    expect(c!.units_in_window).toBe(6)
  })

  it("🔑 A SELLER SEES ONLY THEIR OWN CONVERSION", async () => {
    const a = await aLiveDealFor(SELLER_A)
    const b = await aLiveDealFor(SELLER_B)
    await anOrder(a.offer, 4, at(-HOUR))
    await anOrder(b.offer, 11, at(-HOUR))

    const mine = await sellerDealConversions(knex, SELLER_A, { now: NOW })
    expect(mine.map((c) => c.price_list_id)).toEqual([a.deal])
    expect(mine[0].units_in_window).toBe(4)
    expect(mine[0].offer_ids).toEqual([a.offer])

    const theirs = await sellerDealConversions(knex, SELLER_B, { now: NOW })
    expect(theirs.map((c) => c.price_list_id)).toEqual([b.deal])
    expect(theirs[0].units_in_window).toBe(11)

    // 🔒 Asking for the other seller's deal by id is a 404-shaped null — the
    // same answer as a deal that does not exist, so nothing is confirmed.
    expect(await sellerDealConversion(knex, SELLER_A, b.deal, NOW)).toBeNull()
    expect(await sellerDealConversion(knex, SELLER_B, a.deal, NOW)).toBeNull()
  })

  it("🔒 the order sum itself refuses another seller's offer, whatever ids it is handed", async () => {
    const b = await aLiveDealFor(SELLER_B)
    await anOrder(b.offer, 11, at(-HOUR))
    // Scoping (3): even handed B's offer id directly, A's sum sees nothing.
    expect(
      await unitsSoldForSellerOffers(knex, SELLER_A, [b.offer], at(-2 * HOUR), NOW)
    ).toBe(0)
    expect(
      await unitsSoldForSellerOffers(knex, SELLER_B, [b.offer], at(-2 * HOUR), NOW)
    ).toBe(11)
  })

  it("🔒 a deal whose ownership link belongs to someone else is not this seller's", async () => {
    // Both scopings are load-bearing: the offer is A's, but A does not own the
    // list, so A has no claim on its numbers.
    const offer = await anOffer(SELLER_A)
    const deal = await aDeal({
      seller: SELLER_B,
      offer,
      starts_at: at(-2 * HOUR),
      ends_at: at(2 * HOUR),
    })
    expect(await sellerDealConversion(knex, SELLER_A, deal, NOW)).toBeNull()
  })

  it("🔒 a price list with no ownership link at all belongs to no seller", async () => {
    const offer = await anOffer(SELLER_A)
    const deal = await aDeal({
      offer,
      starts_at: at(-2 * HOUR),
      ends_at: at(2 * HOUR),
      unowned: true,
    })
    expect(await sellerDealConversion(knex, SELLER_A, deal, NOW)).toBeNull()
  })

  it("⛔ refuses to read anything without a resolved seller", async () => {
    await expect(sellerDealConversions(knex, "", {})).rejects.toThrow(DealConversionRejected)
    await expect(sellerDealConversion(knex, "", "plist_x")).rejects.toThrow(/must be resolved/)
    await expect(
      unitsSoldForSellerOffers(knex, "", ["offer_x"], at(-HOUR), NOW)
    ).rejects.toThrow(/seller_id is required/)
  })

  it("🔑 A FAILED ORDER READ YIELDS NULL, NOT 0", async () => {
    const { offer, deal } = await aLiveDealFor(SELLER_A)
    await anOrder(offer, 5, at(-HOUR))
    // Sanity first: the read works, so the null below is the break and not the
    // fixture.
    expect((await sellerDealConversion(knex, SELLER_A, deal, NOW))!.units_in_window).toBe(5)

    await client.query(`ALTER TABLE order_item RENAME COLUMN quantity TO quantity_gone`)
    try {
      const c = await sellerDealConversion(knex, SELLER_A, deal, NOW)
      // The deal is still found — only the number is unknown.
      expect(c).not.toBeNull()
      expect(c!.units_in_window).toBeNull()
      expect(c!.units_before_window).toBeNull()
      expect(c!.read_failed).toBe(true)
      // ⛔ The exact regression: a broken query that reads as "nobody bought it".
      expect(c!.units_in_window).not.toBe(0)
    } finally {
      await client.query(`ALTER TABLE order_item RENAME COLUMN quantity_gone TO quantity`)
    }
  })

  it("a missing link table is also null, not 0", async () => {
    const { offer, deal } = await aLiveDealFor(SELLER_A)
    await anOrder(offer, 5, at(-HOUR))
    await withTableHidden("order_order_line_item_offer_offer", async () => {
      const c = await sellerDealConversion(knex, SELLER_A, deal, NOW)
      expect(c!.units_in_window).toBeNull()
      expect(c!.read_failed).toBe(true)
    })
  })

  it("a genuine zero is 0, and is told apart from a failure", async () => {
    const { deal } = await aLiveDealFor(SELLER_A)
    const c = await sellerDealConversion(knex, SELLER_A, deal, NOW)
    // Nobody bought it, and the read worked. That IS zero.
    expect(c!.units_in_window).toBe(0)
    expect(c!.units_before_window).toBe(0)
    expect(c!.read_failed).toBe(false)
  })

  it("🔑 nothing to count and no range to count it in are UNMEASURABLE — null, never 0", async () => {
    // Both of these are "we did not look", and 0 is "we looked and nobody
    // bought it". A seller reading 0 concludes their deal failed; they must
    // read "unknown" instead. An empty candidate list happens to a deal whose
    // priced offers have all been withdrawn, and a zero-length range happens
    // to the before-window stretch of a deal that starts at its own baseline.
    const offer = await anOffer(SELLER_A)
    await anOrder(offer, 7, at(-HOUR))

    // Positive control: with offers and a real range, the reader works.
    expect(
      await unitsSoldForSellerOffers(knex, SELLER_A, [offer], at(-2 * HOUR), NOW)
    ).toBe(7)

    // Nothing to count.
    const noOffers = await unitsSoldForSellerOffers(knex, SELLER_A, [], at(-2 * HOUR), NOW)
    expect(noOffers).toBeNull()
    expect(noOffers).not.toBe(0)

    // No range to count inside: zero-length, then inverted.
    const empty = await unitsSoldForSellerOffers(knex, SELLER_A, [offer], NOW, NOW)
    expect(empty).toBeNull()
    expect(empty).not.toBe(0)
    const inverted = await unitsSoldForSellerOffers(
      knex, SELLER_A, [offer], NOW, at(-2 * HOUR)
    )
    expect(inverted).toBeNull()
    expect(inverted).not.toBe(0)
  })

  it("an upcoming deal is NOT measurable — null, never 0", async () => {
    const offer = await anOffer(SELLER_A)
    const deal = await aDeal({ offer, starts_at: at(2 * HOUR), ends_at: at(5 * HOUR) })
    const c = await sellerDealConversion(knex, SELLER_A, deal, NOW)
    expect(c!.phase).toBe("UPCOMING")
    expect(c!.measurable).toBe(false)
    expect(c!.read_failed).toBe(false)
    // Nothing has had the chance to happen. "0 sold" would read as failure.
    expect(c!.units_in_window).toBeNull()
    expect(c!.units_before_window).toBeNull()
  })

  it("an ended deal measures its whole window, not up to now", async () => {
    const offer = await anOffer(SELLER_A)
    const deal = await aDeal({ offer, starts_at: at(-5 * HOUR), ends_at: at(-3 * HOUR) })
    await anOrder(offer, 8, at(-4 * HOUR))
    // After it closed: neither window.
    await anOrder(offer, 50, at(-HOUR))
    const c = await sellerDealConversion(knex, SELLER_A, deal, NOW)
    expect(c!.phase).toBe("ENDED")
    expect(c!.window_to.toISOString()).toBe(at(-3 * HOUR).toISOString())
    expect(c!.elapsed_ms).toBe(2 * HOUR)
    expect(c!.units_in_window).toBe(8)
  })

  it("🔑 millisecond precision survives into the measured bounds", async () => {
    const offer = await anOffer(SELLER_A)
    const starts_at = new Date("2027-01-05T09:15:00.137Z")
    const ends_at = new Date("2027-01-05T10:15:00.921Z")
    const deal = await aDeal({ offer, starts_at, ends_at })
    const c = await sellerDealConversion(knex, SELLER_A, deal, NOW)
    expect(c!.window_from.toISOString()).toBe("2027-01-05T09:15:00.137Z")
    expect(c!.window_to.toISOString()).toBe("2027-01-05T10:15:00.921Z")
    // The baseline is exactly as long as the window, to the millisecond.
    expect(c!.window_to.getTime() - c!.window_from.getTime()).toBe(
      c!.baseline_to.getTime() - c!.baseline_from.getTime()
    )
  })

  it("a deal missing an instant has no conversion row — there is no window to measure", async () => {
    const offer = await anOffer(SELLER_A)
    const open = await aDeal({ offer, starts_at: at(-HOUR), ends_at: null })
    const unscheduled = await aDeal({ offer, starts_at: null, ends_at: at(HOUR) })
    expect(await sellerDealConversion(knex, SELLER_A, open, NOW)).toBeNull()
    expect(await sellerDealConversion(knex, SELLER_A, unscheduled, NOW)).toBeNull()
    expect(await sellerDealConversions(knex, SELLER_A, { now: NOW })).toEqual([])
  })

  it("⛔ reports no ratio, multiple or uplift — two real integers and the windows they came from", async () => {
    const { offer, deal } = await aLiveDealFor(SELLER_A)
    await anOrder(offer, 5, at(-HOUR))
    const c = await sellerDealConversion(knex, SELLER_A, deal, NOW)
    expect(Object.keys(c!).some((k) => /uplift|ratio|multiple|pct|percent/i.test(k))).toBe(
      false
    )
  })
})
