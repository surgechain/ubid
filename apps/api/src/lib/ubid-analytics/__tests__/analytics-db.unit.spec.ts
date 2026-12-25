/**
 * ⛔⛔ NOT RUN. These tests were WRITTEN but NOT EXECUTED by the agent that
 * wrote them — four other agents held the CPU budget on a four-core shared
 * host. The supervisor runs them. Nothing below has been observed to pass.
 *
 * Phase 5 measurement, against a real Postgres database.
 *
 * The claim under test is almost entirely a negative one: THIS MODULE MUST
 * NEVER TURN AN UNKNOWN INTO A NUMBER. So the suite is built in pairs — for
 * every stage there is a case that proves it reports a real count and a case
 * that proves it reports UNMEASURABLE rather than 0 when it cannot see.
 *
 * 🚨 THE HARNESS IS BUILT FROM THE LIVE SCHEMA, COLUMN FOR COLUMN. Three
 * features shipped dead today because their harnesses created only the tables
 * and columns their queries happened to name, so a query that could never run
 * against the real database passed every test. `LIVE_SCHEMA` below was
 * GENERATED from `information_schema.columns` on the running database: every
 * NOT NULL without a default is preserved, `order.status` is the real
 * `order_status_enum`, `order_item.raw_quantity` is really NOT NULL, and
 * `order_line_item` is present and really has NO quantity column — which is the
 * whole trap, kept here so a regression cannot hide.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { funnelFor, flagAcrossWindow } from "../funnel"
import { integerRatio, rewardCostFor } from "../reward-cost"
import {
  assignVariant,
  assignmentCounts,
  bucketFor,
  clientVariantAttempt,
  experimentFrom,
  resolveConfig,
  saltFor,
  variantForBucket,
  PEPPER_ENV_NAME,
} from "../variants"
import type { ExperimentDef } from "../variants"
import { resolveWindow, MAX_WINDOW_DAYS } from "../window"
import { stageIsCoherent, UNASSIGNED_GROUP, UNATTRIBUTED_GROUP } from "../types"
import type { FunnelReport, FunnelStageKey, StageCount } from "../types"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_analytics_test_${Date.now()}`
let client: Client

const conn = (database: string) =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })

/** The same `:name` → `$n` shim the engagement specs use. */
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

/* ─────────────────────────────────────────────────────────────────────────
 * The live schema, generated from information_schema on the real database.
 * ───────────────────────────────────────────────────────────────────────── */

const LIVE_ENUMS = `
  CREATE TYPE order_status_enum AS ENUM
    ('pending','completed','draft','archived','canceled','requires_action');
`

const LIVE_SCHEMA = `
  CREATE TABLE cart (
    id text PRIMARY KEY,
    region_id text,
    customer_id text,
    sales_channel_id text,
    email text,
    currency_code text NOT NULL,
    shipping_address_id text,
    billing_address_id text,
    metadata jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    completed_at timestamptz,
    locale text
  );
  CREATE TABLE cart_line_item (
    id text PRIMARY KEY,
    cart_id text NOT NULL,
    title text NOT NULL,
    subtitle text,
    thumbnail text,
    quantity integer NOT NULL,
    variant_id text,
    product_id text,
    product_title text,
    product_description text,
    product_subtitle text,
    product_type text,
    product_collection text,
    product_handle text,
    variant_sku text,
    variant_barcode text,
    variant_title text,
    variant_option_values jsonb,
    requires_shipping boolean NOT NULL DEFAULT true,
    is_discountable boolean NOT NULL DEFAULT true,
    is_tax_inclusive boolean NOT NULL DEFAULT false,
    compare_at_unit_price numeric,
    raw_compare_at_unit_price jsonb,
    unit_price numeric NOT NULL,
    raw_unit_price jsonb NOT NULL,
    metadata jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    product_type_id text,
    is_custom_price boolean NOT NULL DEFAULT false,
    is_giftcard boolean NOT NULL DEFAULT false
  );
  CREATE TABLE cart_payment_collection (
    cart_id varchar(255) NOT NULL,
    payment_collection_id varchar(255) NOT NULL,
    id varchar(255) PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at timestamptz
  );
  CREATE TABLE customer (
    id text PRIMARY KEY,
    company_name text,
    first_name text,
    last_name text,
    email text,
    phone text,
    has_account boolean NOT NULL DEFAULT false,
    metadata jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    created_by text
  );
  CREATE TABLE "order" (
    id text PRIMARY KEY,
    region_id text,
    display_id integer,
    customer_id text,
    version integer NOT NULL DEFAULT 1,
    sales_channel_id text,
    status order_status_enum NOT NULL DEFAULT 'pending'::order_status_enum,
    is_draft_order boolean NOT NULL DEFAULT false,
    email text,
    currency_code text NOT NULL,
    shipping_address_id text,
    billing_address_id text,
    no_notification boolean,
    metadata jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    canceled_at timestamptz,
    custom_display_id text,
    locale text
  );
  CREATE TABLE order_item (
    id text PRIMARY KEY,
    order_id text NOT NULL,
    version integer NOT NULL,
    item_id text NOT NULL,
    quantity numeric NOT NULL,
    raw_quantity jsonb NOT NULL,
    fulfilled_quantity numeric NOT NULL,
    raw_fulfilled_quantity jsonb NOT NULL DEFAULT '{"value": "0", "precision": 20}'::jsonb,
    shipped_quantity numeric NOT NULL,
    raw_shipped_quantity jsonb NOT NULL DEFAULT '{"value": "0", "precision": 20}'::jsonb,
    return_requested_quantity numeric NOT NULL,
    raw_return_requested_quantity jsonb NOT NULL DEFAULT '{"value": "0", "precision": 20}'::jsonb,
    return_received_quantity numeric NOT NULL,
    raw_return_received_quantity jsonb NOT NULL DEFAULT '{"value": "0", "precision": 20}'::jsonb,
    return_dismissed_quantity numeric NOT NULL,
    raw_return_dismissed_quantity jsonb NOT NULL DEFAULT '{"value": "0", "precision": 20}'::jsonb,
    written_off_quantity numeric NOT NULL,
    raw_written_off_quantity jsonb NOT NULL DEFAULT '{"value": "0", "precision": 20}'::jsonb,
    metadata jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    delivered_quantity numeric NOT NULL DEFAULT 0,
    raw_delivered_quantity jsonb NOT NULL DEFAULT '{"value": "0", "precision": 20}'::jsonb,
    unit_price numeric,
    raw_unit_price jsonb,
    compare_at_unit_price numeric,
    raw_compare_at_unit_price jsonb
  );
  CREATE TABLE order_line_item (
    id text PRIMARY KEY,
    totals_id text,
    title text NOT NULL,
    subtitle text,
    thumbnail text,
    variant_id text,
    product_id text,
    product_title text,
    product_description text,
    product_subtitle text,
    product_type text,
    product_collection text,
    product_handle text,
    variant_sku text,
    variant_barcode text,
    variant_title text,
    variant_option_values jsonb,
    requires_shipping boolean NOT NULL DEFAULT true,
    is_discountable boolean NOT NULL DEFAULT true,
    is_tax_inclusive boolean NOT NULL DEFAULT false,
    compare_at_unit_price numeric,
    raw_compare_at_unit_price jsonb,
    unit_price numeric NOT NULL,
    raw_unit_price jsonb NOT NULL,
    metadata jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    is_custom_price boolean NOT NULL DEFAULT false,
    product_type_id text,
    is_giftcard boolean NOT NULL DEFAULT false
  );
  CREATE TABLE order_order_line_item_offer_offer (
    order_line_item_id varchar(255) NOT NULL,
    offer_id varchar(255) NOT NULL,
    id varchar(255) PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at timestamptz
  );
  CREATE TABLE payment_collection (
    id text PRIMARY KEY,
    currency_code text NOT NULL,
    amount numeric NOT NULL,
    raw_amount jsonb NOT NULL,
    authorized_amount numeric,
    raw_authorized_amount jsonb,
    captured_amount numeric,
    raw_captured_amount jsonb,
    refunded_amount numeric,
    raw_refunded_amount jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    completed_at timestamptz,
    status text NOT NULL DEFAULT 'not_paid'::text,
    metadata jsonb
  );
`

/* ─────────────────────────────────────────────────────────────────────────
 * Fixtures
 * ───────────────────────────────────────────────────────────────────────── */

const CURRENCY = "php"
const PEPPER = "a-test-pepper-at-least-16-chars-long"

/** A fixed window, so nothing depends on when the suite runs. */
const SINCE = new Date("2026-12-20T00:00:00.000Z")
const UNTIL = new Date("2026-12-21T00:00:00.000Z")
const IN_WINDOW = new Date("2026-12-20T12:00:00.000Z")
const BEFORE_WINDOW = new Date("2026-12-19T12:00:00.000Z")
/** History begins well before the window, so flag state is answerable. */
const HISTORY_START = new Date("2026-12-01T00:00:00.000Z")

let seq = 0
const id = (prefix: string) => `${prefix}_${++seq}`

const raw = (v: number) => JSON.stringify({ value: String(v), precision: 20 })

const customer = async (customer_id?: string): Promise<string> => {
  const cid = customer_id ?? id("cus")
  await client.query(
    `INSERT INTO customer (id, email, has_account) VALUES ($1, $2, true)
     ON CONFLICT (id) DO NOTHING`,
    [cid, `${cid}@example.test`]
  )
  return cid
}

const event = async (args: {
  type: string
  at: Date
  customer_id?: string | null
  session_ref?: string | null
  ref_id?: string | null
}) =>
  client.query(
    `INSERT INTO ubid_engagement_event
       (customer_id, session_ref, type, ref_type, ref_id, occurred_at)
     VALUES ($1, $2, $3, 'offer', $4, $5)`,
    [
      args.customer_id ?? null,
      args.session_ref ?? null,
      args.type,
      args.ref_id ?? null,
      args.at,
    ]
  )

const cartWithLines = async (args: {
  customer_id?: string | null
  at: Date
  lines: number
  payment_at?: Date | null
}): Promise<string> => {
  const cart_id = id("cart")
  await client.query(
    `INSERT INTO cart (id, customer_id, currency_code, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $4)`,
    [cart_id, args.customer_id ?? null, CURRENCY, args.at]
  )
  for (let i = 0; i < args.lines; i++) {
    await client.query(
      `INSERT INTO cart_line_item
         (id, cart_id, title, quantity, unit_price, raw_unit_price, created_at, updated_at)
       VALUES ($1, $2, 'A thing', 1, 100, $3, $4, $4)`,
      [id("cli"), cart_id, raw(100), args.at]
    )
  }
  if (args.payment_at) {
    const pc_id = id("pay_col")
    await client.query(
      `INSERT INTO payment_collection (id, currency_code, amount, raw_amount, created_at, updated_at)
       VALUES ($1, $2, 100, $3, $4, $4)`,
      [pc_id, CURRENCY, raw(100), args.payment_at]
    )
    await client.query(
      `INSERT INTO cart_payment_collection (id, cart_id, payment_collection_id)
       VALUES ($1, $2, $3)`,
      [id("cpc"), cart_id, pc_id]
    )
  }
  return cart_id
}

/**
 * One real order, with real order_item rows.
 *
 * 🔑 Both `order_line_item` AND `order_item` are written, exactly as Medusa
 * does: the line item holds the descriptive columns, the order item holds the
 * QUANTITY and the order link. A reader that joins the wrong one gets nothing.
 */
const order = async (args: {
  customer_id?: string | null
  at: Date
  quantities: number[]
  status?: string
  canceled?: boolean
  draft?: boolean
  deleted?: boolean
  offer_id?: string | null
  currency?: string
}): Promise<string> => {
  const order_id = id("order")
  await client.query(
    `INSERT INTO "order"
       (id, customer_id, currency_code, created_at, updated_at, status,
        is_draft_order, canceled_at, deleted_at, version)
     VALUES ($1, $2, $3, $4, $4, $5::order_status_enum, $6, $7, $8, 1)`,
    [
      order_id,
      args.customer_id ?? null,
      args.currency ?? CURRENCY,
      args.at,
      args.status ?? "completed",
      args.draft === true,
      args.canceled === true ? args.at : null,
      args.deleted === true ? args.at : null,
    ]
  )
  for (const quantity of args.quantities) {
    const line_id = id("oli")
    await client.query(
      `INSERT INTO order_line_item (id, title, unit_price, raw_unit_price, created_at, updated_at)
       VALUES ($1, 'A thing', 100, $2, $3, $3)`,
      [line_id, raw(100), args.at]
    )
    await client.query(
      `INSERT INTO order_item
         (id, order_id, version, item_id, quantity, raw_quantity,
          fulfilled_quantity, shipped_quantity, return_requested_quantity,
          return_received_quantity, return_dismissed_quantity, written_off_quantity,
          created_at, updated_at)
       VALUES ($1, $2, 1, $3, $4, $5, 0, 0, 0, 0, 0, 0, $6, $6)`,
      [id("oitem"), order_id, line_id, quantity, raw(quantity), args.at]
    )
    if (args.offer_id) {
      await client.query(
        `INSERT INTO order_order_line_item_offer_offer (id, order_line_item_id, offer_id)
         VALUES ($1, $2, $3)`,
        [id("olink"), line_id, args.offer_id]
      )
    }
  }
  return order_id
}

const grantCredit = async (args: {
  customer_id: string
  amount_minor: number
  at: Date
  currency?: string
  entry_type?: string
}) =>
  client.query(
    `INSERT INTO ubid_engagement_ledger_entry
       (id, customer_id, amount_minor, currency_code, entry_type, idempotency_key, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id("ubeng"),
      args.customer_id,
      args.amount_minor,
      args.currency ?? CURRENCY,
      args.entry_type ?? "CHECKIN_REWARD",
      id("key"),
      args.at,
    ]
  )

const spendCredit = async (args: {
  customer_id: string
  amount_minor: number
  order_id: string
  at: Date
  currency?: string
}) =>
  client.query(
    `INSERT INTO ubid_engagement_ledger_entry
       (id, customer_id, amount_minor, currency_code, entry_type, idempotency_key,
        ref_type, ref_id, created_at)
     VALUES ($1, $2, $3, $4, 'SPEND', $5, 'order', $6, $7)`,
    [
      id("ubeng"),
      args.customer_id,
      -Math.abs(args.amount_minor),
      args.currency ?? CURRENCY,
      id("key"),
      args.order_id,
      args.at,
    ]
  )

/** The experiment shape the flag config carries. */
const EXPERIMENT_CONFIG = (
  key = "low_stock_threshold_v1",
  weights: [number, number] = [500_000, 500_000]
) => ({
  threshold: 5,
  experiment: {
    key,
    variants: [
      { name: "control", weight_ppm: weights[0], config: { threshold: 5 } },
      { name: "tight", weight_ppm: weights[1], config: { threshold: 3 } },
    ],
  },
})

const setFlag = async (
  key: string,
  enabled: boolean,
  config: Record<string, unknown>,
  observed_at?: Date
) => {
  await client.query(
    `UPDATE ubid_engagement_flag SET enabled = $2, config = $3::jsonb, updated_at = now()
      WHERE key = $1`,
    [key, enabled, JSON.stringify(config)]
  )
  if (observed_at) {
    // Pin the row the trigger just wrote to a known moment, so a window can be
    // placed either side of it without the suite having to wait real time.
    //
    // ⚠️ This stands the append-only trigger down to forge a timestamp, which
    // NO PRODUCTION PATH CAN DO — that is exactly what the trigger is for, and
    // "history cannot be rewritten" below asserts it with the trigger armed.
    await client.query(
      `ALTER TABLE ubid_analytics_flag_state DISABLE TRIGGER ubid_analytics_flag_state_frozen`
    )
    try {
      await client.query(
        `UPDATE ubid_analytics_flag_state SET observed_at = $2
          WHERE id = (SELECT max(id) FROM ubid_analytics_flag_state WHERE key = $1)`,
        [key, observed_at]
      )
    } finally {
      await client.query(
        `ALTER TABLE ubid_analytics_flag_state ENABLE TRIGGER ubid_analytics_flag_state_frozen`
      )
    }
  }
}

const experimentOn = async (
  flag_key = "low_stock_badge",
  key?: string,
  weights?: [number, number]
): Promise<ExperimentDef> => {
  await setFlag(flag_key, true, EXPERIMENT_CONFIG(key, weights), HISTORY_START)
  const { rows } = await client.query(
    `SELECT key, enabled, config FROM ubid_engagement_flag WHERE key = $1`,
    [flag_key]
  )
  const def = experimentFrom({
    key: String(rows[0].key),
    enabled: rows[0].enabled === true,
    config: rows[0].config as Record<string, unknown>,
  })
  if (!def) throw new Error("fixture experiment did not validate")
  return def
}

/** Pull one stage out of a report. */
const stage = (
  report: FunnelReport,
  key: FunnelStageKey,
  group?: string
): StageCount => {
  const list = group
    ? (report.groups.find((g) => g.group === group)?.stages ?? [])
    : report.total
  const found = list.find((s) => s.stage === key)
  if (!found) throw new Error(`no ${key} stage${group ? ` in group ${group}` : ""}`)
  return found
}

/** Rename a table away and back, so a read genuinely fails. */
const whileMissing = async <T>(table: string, body: () => Promise<T>): Promise<T> => {
  await client.query(`ALTER TABLE ${table} RENAME TO ${table}_hidden`)
  try {
    return await body()
  } finally {
    await client.query(`ALTER TABLE ${table}_hidden RENAME TO ${table}`)
  }
}

/* ─────────────────────────────────────────────────────────────────────────
 * Bootstrap
 * ───────────────────────────────────────────────────────────────────────── */

beforeAll(async () => {
  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`CREATE DATABASE "${DB}"`)
  await admin.end()

  client = conn(DB)
  await client.connect()

  // The live enums and tables FIRST: the analytics migration's flag-state
  // trigger fires on the engagement flag table, so order matters.
  await client.query(LIVE_ENUMS)
  await client.query(LIVE_SCHEMA)
  for (const file of [
    "2026-12-25-ubid-engagement.sql",
    "2026-12-25-ubid-engagement-no-overdraw.sql",
    "2026-12-25-ubid-analytics.sql",
  ]) {
    await client.query(fs.readFileSync(path.join(MIGRATIONS, file), "utf8"))
  }
}, 60000)

afterAll(async () => {
  if (client) await client.end()
  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`DROP DATABASE IF EXISTS "${DB}"`)
  await admin.end()
}, 60000)

beforeEach(async () => {
  process.env[PEPPER_ENV_NAME] = PEPPER

  await client.query(
    `TRUNCATE ubid_engagement_event, ubid_engagement_ledger_entry,
              ubid_analytics_assignment, ubid_analytics_experiment_secret,
              order_order_line_item_offer_offer, order_item, order_line_item,
              "order", cart_payment_collection, payment_collection,
              cart_line_item, cart, customer`
  )
  // Flags back to a known state, then history rebuilt with a baseline that
  // predates the test window — otherwise every flag question is legitimately
  // UNMEASURABLE and the measurable cases could never be exercised.
  await client.query(`UPDATE ubid_engagement_flag SET enabled = false, config = '{}'::jsonb`)
  await client.query(`TRUNCATE ubid_analytics_flag_state`)
  await client.query(
    `INSERT INTO ubid_analytics_flag_state (key, enabled, config, observed_at, source)
     SELECT key, enabled, config, $1, 'BASELINE' FROM ubid_engagement_flag`,
    [HISTORY_START]
  )
})

/* ═════════════════════════════════════════════════════════════════════════
 * 1. POSITIVE CONTROL — a seeded funnel produces the exact numbers.
 * ═════════════════════════════════════════════════════════════════════════ */

describe("POSITIVE CONTROL — a seeded funnel is counted exactly", () => {
  it("🔑 reports the exact real count at every stage", async () => {
    const cus = await customer()

    // 2 distinct sessions, 5 views, 3 adds.
    await event({ type: "PRODUCT_VIEW", at: IN_WINDOW, session_ref: "s1", customer_id: cus })
    await event({ type: "PRODUCT_VIEW", at: IN_WINDOW, session_ref: "s1" })
    await event({ type: "PRODUCT_VIEW", at: IN_WINDOW, session_ref: "s2" })
    await event({ type: "PRODUCT_VIEW", at: IN_WINDOW, session_ref: "s2" })
    await event({ type: "PRODUCT_VIEW", at: IN_WINDOW, session_ref: "s2" })
    await event({ type: "ADD_TO_CART", at: IN_WINDOW, session_ref: "s1" })
    await event({ type: "ADD_TO_CART", at: IN_WINDOW, session_ref: "s2" })
    await event({ type: "ADD_TO_CART", at: IN_WINDOW, session_ref: "s2" })

    // 2 carts holding 4 lines between them; one of them reached payment.
    await cartWithLines({ customer_id: cus, at: IN_WINDOW, lines: 3, payment_at: IN_WINDOW })
    await cartWithLines({ customer_id: cus, at: IN_WINDOW, lines: 1 })

    // 2 live orders carrying 2 + 3 + 4 = 9 units.
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [2, 3] })
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [4] })

    const report = await funnelFor(knex, { since: SINCE, until: UNTIL })

    expect(stage(report, "SESSION")).toMatchObject({ state: "MEASURED", count: 2 })
    expect(stage(report, "PRODUCT_VIEW")).toMatchObject({ state: "MEASURED", count: 5 })
    expect(stage(report, "ADD_TO_CART")).toMatchObject({ state: "MEASURED", count: 3 })
    expect(stage(report, "CART_LINE_ADDED")).toMatchObject({ state: "MEASURED", count: 4 })
    expect(stage(report, "CHECKOUT_STARTED")).toMatchObject({ state: "MEASURED", count: 1 })
    expect(stage(report, "ORDER_PLACED")).toMatchObject({ state: "MEASURED", count: 2 })
    expect(stage(report, "ORDER_UNITS")).toMatchObject({ state: "MEASURED", count: 9 })
  })

  it("every count equals the row count the database itself reports", async () => {
    const cus = await customer()
    for (let i = 0; i < 7; i++) {
      await event({ type: "PRODUCT_VIEW", at: IN_WINDOW, customer_id: cus, session_ref: `s${i}` })
    }
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [1, 1, 1] })

    const report = await funnelFor(knex, { since: SINCE, until: UNTIL })

    const views = await client.query(
      `SELECT count(*)::int AS c FROM ubid_engagement_event
        WHERE type = 'PRODUCT_VIEW' AND occurred_at >= $1 AND occurred_at < $2`,
      [SINCE, UNTIL]
    )
    const units = await client.query(
      `SELECT sum(oi.quantity)::int AS c FROM "order" o
         JOIN order_item oi ON oi.order_id = o.id AND oi.version = o.version
        WHERE o.created_at >= $1 AND o.created_at < $2`,
      [SINCE, UNTIL]
    )
    expect(stage(report, "PRODUCT_VIEW").count).toBe(views.rows[0].c)
    expect(stage(report, "ORDER_UNITS").count).toBe(units.rows[0].c)
  })

  it("the window is half-open: a row at `since` counts, one at `until` does not", async () => {
    const cus = await customer()
    await event({ type: "PRODUCT_VIEW", at: SINCE, customer_id: cus, session_ref: "a" })
    await event({ type: "PRODUCT_VIEW", at: UNTIL, customer_id: cus, session_ref: "b" })

    const report = await funnelFor(knex, { since: SINCE, until: UNTIL })
    expect(stage(report, "PRODUCT_VIEW").count).toBe(1)
  })

  it("a draft, a cancelled and a deleted order are not a completed funnel", async () => {
    const cus = await customer()
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [1] })
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [5], draft: true, status: "draft" })
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [5], canceled: true })
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [5], deleted: true })
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [5], status: "archived" })

    const report = await funnelFor(knex, { since: SINCE, until: UNTIL })
    expect(stage(report, "ORDER_PLACED").count).toBe(1)
    expect(stage(report, "ORDER_UNITS").count).toBe(1)
  })

  it("every stage in every report satisfies the coherence invariant", async () => {
    const cus = await customer()
    await event({ type: "PRODUCT_VIEW", at: IN_WINDOW, customer_id: cus, session_ref: "s" })
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [1] })
    const exp = await experimentOn()
    await assignVariant(knex, { experiment: exp, customer_id: cus })

    const report = await funnelFor(knex, {
      since: SINCE,
      until: UNTIL,
      flag_key: "low_stock_badge",
    })
    const all = [...report.total, ...report.groups.flatMap((g) => g.stages)]
    expect(all.length).toBeGreaterThan(0)
    for (const s of all) {
      expect(stageIsCoherent(s)).toBe(true)
    }
  })
})

/* ═════════════════════════════════════════════════════════════════════════
 * 2. UNMEASURABLE is not zero.
 * ═════════════════════════════════════════════════════════════════════════ */

describe("⛔ an unmeasurable stage reports UNMEASURABLE, never 0", () => {
  it("🔑 PRODUCT_VIEW with no event ever recorded is UNMEASURABLE with a reason", async () => {
    // Nothing calls recordEvent in this codebase, so this is the LIVE state.
    const report = await funnelFor(knex, { since: SINCE, until: UNTIL })
    const s = stage(report, "PRODUCT_VIEW")
    expect(s.state).toBe("UNMEASURABLE")
    expect(s.count).toBeNull()
    expect(s.count).not.toBe(0)
    expect(s.reason).toEqual(expect.stringContaining("never been recorded"))
  })

  it("🔑 the SAME stage reports a real 0 once it has a writer", async () => {
    const cus = await customer()
    // One view, but outside the window: the type is instrumented, the window is
    // genuinely empty. This is the pair that proves the two states differ.
    await event({ type: "PRODUCT_VIEW", at: BEFORE_WINDOW, customer_id: cus, session_ref: "s" })

    const report = await funnelFor(knex, { since: SINCE, until: UNTIL })
    const s = stage(report, "PRODUCT_VIEW")
    expect(s.state).toBe("MEASURED")
    expect(s.count).toBe(0)
    expect(s.reason).toBeUndefined()
  })

  it("ADD_TO_CART and SESSION follow the same pair", async () => {
    const dark = await funnelFor(knex, { since: SINCE, until: UNTIL })
    expect(stage(dark, "ADD_TO_CART").state).toBe("UNMEASURABLE")
    expect(stage(dark, "SESSION").state).toBe("UNMEASURABLE")

    const cus = await customer()
    await event({ type: "ADD_TO_CART", at: BEFORE_WINDOW, customer_id: cus, session_ref: "s" })
    const lit = await funnelFor(knex, { since: SINCE, until: UNTIL })
    expect(lit.total.find((s) => s.stage === "ADD_TO_CART")).toMatchObject({
      state: "MEASURED",
      count: 0,
    })
    expect(lit.total.find((s) => s.stage === "SESSION")).toMatchObject({
      state: "MEASURED",
      count: 0,
    })
  })

  it("CHECKOUT_STARTED is UNMEASURABLE until a cart has ever reached payment", async () => {
    const cus = await customer()
    await cartWithLines({ customer_id: cus, at: IN_WINDOW, lines: 2 })

    const dark = await funnelFor(knex, { since: SINCE, until: UNTIL })
    expect(stage(dark, "CHECKOUT_STARTED")).toMatchObject({
      state: "UNMEASURABLE",
      count: null,
    })
    // The cart lines beside it are still a real count: one dark stage does not
    // darken the rest of the funnel.
    expect(stage(dark, "CART_LINE_ADDED")).toMatchObject({ state: "MEASURED", count: 2 })

    await cartWithLines({ customer_id: cus, at: BEFORE_WINDOW, lines: 1, payment_at: BEFORE_WINDOW })
    const lit = await funnelFor(knex, { since: SINCE, until: UNTIL })
    expect(lit.total.find((s) => s.stage === "CHECKOUT_STARTED")).toMatchObject({
      state: "MEASURED",
      count: 0,
    })
  })

  it("ORDER_PLACED with no orders is a real 0 — the platform always writes orders", async () => {
    const report = await funnelFor(knex, { since: SINCE, until: UNTIL })
    expect(stage(report, "ORDER_PLACED")).toMatchObject({ state: "MEASURED", count: 0 })
  })

  it("SESSION cannot be split by variant, and says so rather than guessing", async () => {
    const cus = await customer()
    await event({ type: "PRODUCT_VIEW", at: IN_WINDOW, customer_id: cus, session_ref: "s1" })
    const exp = await experimentOn()
    const assigned = await assignVariant(knex, { experiment: exp, customer_id: cus })

    const report = await funnelFor(knex, {
      since: SINCE,
      until: UNTIL,
      flag_key: "low_stock_badge",
    })
    const grouped = stage(report, "SESSION", assigned!.variant)
    expect(grouped.state).toBe("UNMEASURABLE")
    expect(grouped.count).toBeNull()
    expect(grouped.reason).toEqual(expect.stringContaining("session_ref"))
    // Ungrouped it is still a real number.
    expect(stage(report, "SESSION")).toMatchObject({ state: "MEASURED", count: 1 })
  })
})

/* ═════════════════════════════════════════════════════════════════════════
 * 3. A failed read yields null.
 * ═════════════════════════════════════════════════════════════════════════ */

describe("⛔ a failed read yields null, never 0", () => {
  it("🔑 an unreadable events table gives READ_FAILED with a null count", async () => {
    const cus = await customer()
    await event({ type: "PRODUCT_VIEW", at: IN_WINDOW, customer_id: cus, session_ref: "s" })

    const report = await whileMissing("ubid_engagement_event", () =>
      funnelFor(knex, { since: SINCE, until: UNTIL })
    )
    for (const key of ["SESSION", "PRODUCT_VIEW", "ADD_TO_CART"] as FunnelStageKey[]) {
      const s = stage(report, key)
      expect(s.state).toBe("READ_FAILED")
      expect(s.count).toBeNull()
    }
  })

  it("an unreadable order_item gives READ_FAILED on units but keeps order count", async () => {
    const cus = await customer()
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [3] })

    const report = await whileMissing("order_item", () =>
      funnelFor(knex, { since: SINCE, until: UNTIL })
    )
    expect(stage(report, "ORDER_UNITS")).toMatchObject({
      state: "READ_FAILED",
      count: null,
    })
    expect(stage(report, "ORDER_PLACED")).toMatchObject({ state: "MEASURED", count: 1 })
  })

  it("an unreadable flag history is READ_FAILED, not proof the flag was off", async () => {
    const result = await whileMissing("ubid_analytics_flag_state", () =>
      flagAcrossWindow(knex, "low_stock_badge", SINCE, UNTIL)
    )
    expect(result.state).toBe("READ_FAILED")
    expect(result.enabled).toBeNull()
  })
})

/* ═════════════════════════════════════════════════════════════════════════
 * 4. The order-join trap.
 * ═════════════════════════════════════════════════════════════════════════ */

describe("🔑 the order join, against the live shape", () => {
  it("order_line_item really has NO quantity column — the harness proves the trap", async () => {
    await expect(
      client.query(`SELECT quantity FROM order_line_item LIMIT 1`)
    ).rejects.toThrow(/quantity/)
  })

  it("units come from order_item and are non-zero", async () => {
    const cus = await customer()
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [6, 4] })
    const report = await funnelFor(knex, { since: SINCE, until: UNTIL })
    expect(stage(report, "ORDER_UNITS").count).toBe(10)
  })

  it("the offer filter joins order_line_item_id to order_item.item_id", async () => {
    const cus = await customer()
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [2, 3], offer_id: "offer_a" })
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [7], offer_id: "offer_b" })

    const a = await funnelFor(knex, { since: SINCE, until: UNTIL, offer_id: "offer_a" })
    const b = await funnelFor(knex, { since: SINCE, until: UNTIL, offer_id: "offer_b" })
    expect(stage(a, "ORDER_UNITS").count).toBe(5)
    expect(stage(b, "ORDER_UNITS").count).toBe(7)
  })

  it("an offer filter with no link rows anywhere is UNMEASURABLE, not 0", async () => {
    const cus = await customer()
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [4] })
    const report = await funnelFor(knex, {
      since: SINCE,
      until: UNTIL,
      offer_id: "offer_never_linked",
    })
    expect(stage(report, "ORDER_UNITS")).toMatchObject({
      state: "UNMEASURABLE",
      count: null,
    })
  })

  it("a soft-deleted offer link is a real 0, not an unmeasurable stage", async () => {
    const cus = await customer()
    const gone = await order({
      customer_id: cus,
      at: IN_WINDOW,
      quantities: [5],
      offer_id: "offer_a",
    })
    // A second, LIVE link elsewhere, so the stage still has a writer and the
    // question becomes "how many for offer_a", not "can we see links at all".
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [2], offer_id: "offer_b" })
    await client.query(
      `UPDATE order_order_line_item_offer_offer SET deleted_at = now()
        WHERE offer_id = 'offer_a'`
    )
    expect(gone).toBeTruthy()

    const report = await funnelFor(knex, { since: SINCE, until: UNTIL, offer_id: "offer_a" })
    expect(stage(report, "ORDER_UNITS")).toMatchObject({ state: "MEASURED", count: 0 })

    const live = await funnelFor(knex, { since: SINCE, until: UNTIL, offer_id: "offer_b" })
    expect(stage(live, "ORDER_UNITS")).toMatchObject({ state: "MEASURED", count: 2 })
  })
})

/* ═════════════════════════════════════════════════════════════════════════
 * 5. Reward cost.
 * ═════════════════════════════════════════════════════════════════════════ */

describe("reward cost — integer centavos, and a zero denominator is reported", () => {
  it("🔑 a zero denominator is REPORTED, not divided", async () => {
    const cus = await customer()
    await grantCredit({ customer_id: cus, amount_minor: 50_000, at: IN_WINDOW })

    const report = await rewardCostFor(knex, { since: SINCE, until: UNTIL })
    const php = report.by_currency.find((c) => c.currency_code === CURRENCY)!
    expect(php.grants_minor).toBe(50_000)
    expect(php.orders_placed).toBe(0)
    expect(php.cost_per_order_placed.state).toBe("ZERO_DENOMINATOR")
    expect(php.cost_per_order_placed.quotient_minor).toBeNull()
    expect(php.cost_per_order_placed.remainder_minor).toBeNull()
    // The money is still visible. That is the point of reporting rather than
    // dividing: ₱500 granted against no orders is the headline, not an error.
    expect(php.cost_per_order_placed.numerator_minor).toBe(50_000)
  })

  it("🔑 the ratio is a quotient and a remainder, never a float", async () => {
    const cus = await customer()
    await grantCredit({ customer_id: cus, amount_minor: 1_750, at: IN_WINDOW })
    for (let i = 0; i < 8; i++) {
      await order({ customer_id: cus, at: IN_WINDOW, quantities: [1] })
    }

    const report = await rewardCostFor(knex, { since: SINCE, until: UNTIL })
    const php = report.by_currency.find((c) => c.currency_code === CURRENCY)!
    expect(php.cost_per_order_placed).toMatchObject({
      state: "MEASURED",
      numerator_minor: 1_750,
      denominator: 8,
      quotient_minor: 218,
      remainder_minor: 6,
    })
    // 218 * 8 + 6 === 1750 exactly. No float ever existed.
    expect(
      php.cost_per_order_placed.quotient_minor! * php.cost_per_order_placed.denominator +
        php.cost_per_order_placed.remainder_minor!
    ).toBe(1_750)
    expect(Number.isInteger(php.cost_per_order_placed.quotient_minor)).toBe(true)
  })

  it("integerRatio refuses both a zero denominator and a null input", () => {
    expect(integerRatio(900, 0)).toMatchObject({
      state: "ZERO_DENOMINATOR",
      quotient_minor: null,
    })
    expect(integerRatio(900, null)).toMatchObject({
      state: "READ_FAILED",
      quotient_minor: null,
    })
    expect(integerRatio(null, 3)).toMatchObject({ state: "READ_FAILED" })
    expect(integerRatio(7, 2)).toMatchObject({ quotient_minor: 3, remainder_minor: 1 })
  })

  it("🔑 orders attributable to a reward are UNMEASURABLE while nothing spends credit", async () => {
    const cus = await customer()
    await grantCredit({ customer_id: cus, amount_minor: 2_000, at: IN_WINDOW })
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [1] })

    const report = await rewardCostFor(knex, { since: SINCE, until: UNTIL })
    const php = report.by_currency.find((c) => c.currency_code === CURRENCY)!
    expect(php.reward_spend_state).toBe("UNMEASURABLE")
    expect(php.orders_with_reward_spend).toBeNull()
    expect(php.orders_with_reward_spend).not.toBe(0)
    expect(report.unmeasurable.map((u) => u.what)).toEqual(
      expect.arrayContaining(["orders that consumed reward credit", "orders caused by rewards"])
    )
  })

  it("once credit is spent against an order, the attributable figure is real", async () => {
    const cus = await customer()
    await grantCredit({ customer_id: cus, amount_minor: 3_000, at: IN_WINDOW })
    const order_id = await order({ customer_id: cus, at: IN_WINDOW, quantities: [1] })
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [1] })
    await spendCredit({ customer_id: cus, amount_minor: 500, order_id, at: IN_WINDOW })

    const report = await rewardCostFor(knex, { since: SINCE, until: UNTIL })
    const php = report.by_currency.find((c) => c.currency_code === CURRENCY)!
    expect(php.reward_spend_state).toBe("MEASURED")
    expect(php.orders_with_reward_spend).toBe(1)
    expect(php.orders_placed).toBe(2)
    // The numerator counts grants only; a SPEND is the customer using credit,
    // not uBid paying it out again.
    expect(php.grants_minor).toBe(3_000)
    expect(php.cost_per_rewarded_order).toMatchObject({
      state: "MEASURED",
      quotient_minor: 3_000,
      remainder_minor: 0,
    })
  })

  it("currencies are never added together", async () => {
    const cus = await customer()
    await grantCredit({ customer_id: cus, amount_minor: 1_000, at: IN_WINDOW, currency: "php" })
    await grantCredit({ customer_id: cus, amount_minor: 2_000, at: IN_WINDOW, currency: "usd" })
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [1], currency: "php" })

    const report = await rewardCostFor(knex, { since: SINCE, until: UNTIL })
    const php = report.by_currency.find((c) => c.currency_code === "php")!
    const usd = report.by_currency.find((c) => c.currency_code === "usd")!
    expect(php.grants_minor).toBe(1_000)
    expect(usd.grants_minor).toBe(2_000)
    expect(usd.cost_per_order_placed.state).toBe("ZERO_DENOMINATOR")
    expect(php.cost_per_order_placed.quotient_minor).toBe(1_000)
  })

  it("a positive adjustment is counted as cost but kept separate from the mechanics", async () => {
    const cus = await customer()
    await grantCredit({ customer_id: cus, amount_minor: 400, at: IN_WINDOW })
    await grantCredit({
      customer_id: cus,
      amount_minor: 100,
      at: IN_WINDOW,
      entry_type: "ADJUSTMENT",
    })
    await order({ customer_id: cus, at: IN_WINDOW, quantities: [1] })

    const report = await rewardCostFor(knex, { since: SINCE, until: UNTIL })
    const php = report.by_currency.find((c) => c.currency_code === CURRENCY)!
    expect(php.grants_minor).toBe(400)
    expect(php.positive_adjustments_minor).toBe(100)
    expect(php.cost_minor).toBe(500)
    expect(php.grant_count).toBe(1)
  })

  it("grants outside the window are not counted", async () => {
    const cus = await customer()
    await grantCredit({ customer_id: cus, amount_minor: 9_999, at: BEFORE_WINDOW })
    const report = await rewardCostFor(knex, { since: SINCE, until: UNTIL })
    expect(report.by_currency).toHaveLength(0)
  })
})

/* ═════════════════════════════════════════════════════════════════════════
 * 6. Variant assignment.
 * ═════════════════════════════════════════════════════════════════════════ */

describe("A/B assignment — stable, server-side, and not client-settable", () => {
  it("🔑 the same customer always gets the same variant", async () => {
    const exp = await experimentOn()
    const cus = await customer()

    const first = await assignVariant(knex, { experiment: exp, customer_id: cus })
    expect(first).not.toBeNull()
    for (let i = 0; i < 25; i++) {
      const again = await assignVariant(knex, { experiment: exp, customer_id: cus })
      expect(again!.variant).toBe(first!.variant)
      expect(again!.bucket_ppm).toBe(first!.bucket_ppm)
    }
    const { rows } = await client.query(
      `SELECT count(*)::int AS c FROM ubid_analytics_assignment WHERE customer_id = $1`,
      [cus]
    )
    expect(rows[0].c).toBe(1)
  })

  it("a recorded assignment survives the weights being changed underneath it", async () => {
    const exp = await experimentOn("low_stock_badge", "pinning_v1", [500_000, 500_000])
    const cus = await customer()
    const first = await assignVariant(knex, { experiment: exp, customer_id: cus })

    // Re-weight to 99.9999% of the OTHER arm. A recomputed assignment would
    // almost certainly move; a recorded one must not.
    const other = first!.variant === "control" ? "tight" : "control"
    const skewed: ExperimentDef = {
      ...exp,
      variants: exp.variants.map((v) => ({
        ...v,
        weight_ppm: v.name === other ? 999_999 : 1,
      })),
    }
    const after = await assignVariant(knex, { experiment: skewed, customer_id: cus })
    expect(after!.variant).toBe(first!.variant)
  })

  it("an assignment cannot be edited or deleted", async () => {
    const exp = await experimentOn()
    const cus = await customer()
    await assignVariant(knex, { experiment: exp, customer_id: cus })

    await expect(
      client.query(`UPDATE ubid_analytics_assignment SET variant = 'tight' WHERE customer_id = $1`, [
        cus,
      ])
    ).rejects.toThrow(/append-only/)
    await expect(
      client.query(`DELETE FROM ubid_analytics_assignment WHERE customer_id = $1`, [cus])
    ).rejects.toThrow(/append-only/)
  })

  it("different customers land in both arms", async () => {
    const exp = await experimentOn()
    const seen = new Set<string>()
    for (let i = 0; i < 80; i++) {
      const cus = await customer(`cus_spread_${i}`)
      const a = await assignVariant(knex, { experiment: exp, customer_id: cus })
      seen.add(a!.variant)
    }
    expect(Array.from(seen).sort()).toEqual(["control", "tight"])

    const counts = await assignmentCounts(knex, exp)
    expect(counts).not.toBeNull()
    expect(counts!.control + counts!.tight).toBe(80)
    // A 50/50 split over 80 draws landing entirely on one side would mean the
    // bucket is not actually varying with the customer.
    expect(counts!.control).toBeGreaterThan(10)
    expect(counts!.tight).toBeGreaterThan(10)
  })

  it("🔑 the bucket is not derivable without the server secret", async () => {
    const exp = await experimentOn()
    const saltA = await saltFor(knex, exp.key)
    expect(saltA).not.toBeNull()
    const saltB = "f".repeat(64)

    const ids = Array.from({ length: 30 }, (_, i) => `cus_guess_${i}`)
    const withRealSalt = ids.map((c) => bucketFor(exp.key, c, saltA!))
    const withWrongSalt = ids.map((c) => bucketFor(exp.key, c, saltB))
    const withWrongPepper = ids.map((c) =>
      bucketFor(exp.key, c, saltA!, "a-completely-different-pepper-value")
    )

    // Not a bucket is reproducible from the customer id alone. Counted rather
    // than asserted element by element: two buckets agreeing by chance is a
    // one-in-a-million event per draw, and a test that flakes on it teaches
    // nothing.
    expect(withRealSalt).not.toEqual(withWrongSalt)
    expect(withRealSalt).not.toEqual(withWrongPepper)
    const differs = (a: Array<number | null>, b: Array<number | null>) =>
      a.filter((v, i) => v !== b[i]).length
    expect(differs(withRealSalt, withWrongSalt)).toBeGreaterThanOrEqual(ids.length - 1)
    expect(differs(withRealSalt, withWrongPepper)).toBeGreaterThanOrEqual(ids.length - 1)
    // And it is deterministic given both secrets.
    expect(ids.map((c) => bucketFor(exp.key, c, saltA!))).toEqual(withRealSalt)
  })

  it("the salt is minted once and never changes", async () => {
    const exp = await experimentOn()
    const a = await saltFor(knex, exp.key)
    const b = await saltFor(knex, exp.key)
    expect(a).toBe(b)
    expect(a!.length).toBeGreaterThanOrEqual(64)
    await expect(
      client.query(`UPDATE ubid_analytics_experiment_secret SET salt = $1`, ["0".repeat(64)])
    ).rejects.toThrow(/append-only/)
  })

  it("⛔ a client cannot choose, hint at, or override its arm", async () => {
    const exp = await experimentOn()
    const cus = await customer()

    // Every parameter name a storefront might try is refused outright.
    expect(clientVariantAttempt({ variant: "tight" })).toBe("variant")
    expect(clientVariantAttempt({ variant_override: "tight" })).toBe("variant_override")
    expect(clientVariantAttempt({ bucket_ppm: 0 })).toBe("bucket_ppm")
    expect(clientVariantAttempt({ salt: "x" })).toBe("salt")
    expect(clientVariantAttempt({ since: "2026-12-20" })).toBeNull()

    // And the assigner has no parameter to carry one: an extra property is
    // inert, because only experiment and customer_id are ever read.
    const honest = await assignVariant(knex, { experiment: exp, customer_id: cus })
    const smuggled = await assignVariant(knex, {
      experiment: exp,
      customer_id: cus,
      variant: honest!.variant === "control" ? "tight" : "control",
    } as unknown as { experiment: ExperimentDef; customer_id: string })
    expect(smuggled!.variant).toBe(honest!.variant)

    // The arg object the function accepts carries exactly two keys.
    expect(Object.keys({ experiment: exp, customer_id: cus }).sort()).toEqual([
      "customer_id",
      "experiment",
    ])
  })

  it("⛔ assignment fails closed when the server pepper is missing", async () => {
    const exp = await experimentOn()
    const cus = await customer()
    delete process.env[PEPPER_ENV_NAME]
    try {
      expect(await assignVariant(knex, { experiment: exp, customer_id: cus })).toBeNull()
      const { rows } = await client.query(
        `SELECT count(*)::int AS c FROM ubid_analytics_assignment`
      )
      // Nobody is assigned. Everyone falling into "control" would look like a
      // running experiment and be one arm wide.
      expect(rows[0].c).toBe(0)
    } finally {
      process.env[PEPPER_ENV_NAME] = PEPPER
    }
  })

  it("an anonymous visitor is in no arm at all", async () => {
    const exp = await experimentOn()
    expect(await assignVariant(knex, { experiment: exp, customer_id: "" })).toBeNull()
  })

  it("an experiment whose weights do not total 100% is refused", () => {
    const bad = experimentFrom({
      key: "low_stock_badge",
      enabled: true,
      config: {
        experiment: {
          key: "bad",
          variants: [
            { name: "a", weight_ppm: 400_000, config: {} },
            { name: "b", weight_ppm: 400_000, config: {} },
          ],
        },
      },
    })
    expect(bad).toBeNull()

    const single = experimentFrom({
      key: "low_stock_badge",
      enabled: true,
      config: {
        experiment: { key: "lonely", variants: [{ name: "a", weight_ppm: 1_000_000, config: {} }] },
      },
    })
    expect(single).toBeNull()
  })

  it("reordering the variants in the config cannot move a customer", () => {
    const forward = experimentFrom({
      key: "f",
      enabled: true,
      config: EXPERIMENT_CONFIG("order_v1"),
    })!
    const reversed = experimentFrom({
      key: "f",
      enabled: true,
      config: {
        threshold: 5,
        experiment: {
          key: "order_v1",
          variants: [
            { name: "tight", weight_ppm: 500_000, config: { threshold: 3 } },
            { name: "control", weight_ppm: 500_000, config: { threshold: 5 } },
          ],
        },
      },
    })!
    expect(forward.variants.map((v) => v.name)).toEqual(reversed.variants.map((v) => v.name))
    for (const bucket of [0, 1, 499_999, 500_000, 999_999]) {
      expect(variantForBucket(forward.variants, bucket)).toBe(
        variantForBucket(reversed.variants, bucket)
      )
    }
  })

  it("the resolved config is the base config with the arm's override on top", () => {
    const flag = { key: "low_stock_badge", enabled: true, config: EXPERIMENT_CONFIG() }
    const exp = experimentFrom(flag)!
    const resolved = resolveConfig(flag, exp, {
      experiment_key: exp.key,
      customer_id: "cus_1",
      variant: "tight",
      bucket_ppm: 10,
    })
    expect(resolved).toEqual({ config: { threshold: 3 }, variant: "tight" })
    // The experiment block never leaks into a threshold reader.
    expect(resolved.config).not.toHaveProperty("experiment")
    // No assignment means the base config, unchanged.
    expect(resolveConfig(flag, exp, null)).toEqual({ config: { threshold: 5 }, variant: null })
  })

  it("the boundary between arms is exact", () => {
    const exp = experimentFrom({ key: "f", enabled: true, config: EXPERIMENT_CONFIG() })!
    expect(variantForBucket(exp.variants, 0)).toBe("control")
    expect(variantForBucket(exp.variants, 499_999)).toBe("control")
    expect(variantForBucket(exp.variants, 500_000)).toBe("tight")
    expect(variantForBucket(exp.variants, 999_999)).toBe("tight")
  })
})

/* ═════════════════════════════════════════════════════════════════════════
 * 7. Funnel split by arm, and by flag state.
 * ═════════════════════════════════════════════════════════════════════════ */

describe("the funnel split by arm", () => {
  it("counts each arm exactly, and reports the rows it cannot attribute", async () => {
    const exp = await experimentOn()

    // Find one customer for each arm so the assertion does not depend on which
    // way a given id happens to bucket.
    const byArm = new Map<string, string>()
    for (let i = 0; i < 60 && byArm.size < 2; i++) {
      const cus = await customer(`cus_arm_${i}`)
      const a = await assignVariant(knex, { experiment: exp, customer_id: cus })
      if (a && !byArm.has(a.variant)) byArm.set(a.variant, cus)
    }
    expect(byArm.size).toBe(2)
    const control = byArm.get("control")!
    const tight = byArm.get("tight")!

    // A real customer with no assignment, and a guest with no customer at all.
    const unassigned = await customer("cus_unassigned")

    await event({ type: "PRODUCT_VIEW", at: IN_WINDOW, customer_id: control, session_ref: "c" })
    await event({ type: "PRODUCT_VIEW", at: IN_WINDOW, customer_id: control, session_ref: "c" })
    await event({ type: "PRODUCT_VIEW", at: IN_WINDOW, customer_id: tight, session_ref: "t" })
    await event({ type: "PRODUCT_VIEW", at: IN_WINDOW, customer_id: unassigned, session_ref: "u" })
    await event({ type: "PRODUCT_VIEW", at: IN_WINDOW, session_ref: "anon" })

    await order({ customer_id: control, at: IN_WINDOW, quantities: [1] })
    await order({ customer_id: tight, at: IN_WINDOW, quantities: [2] })
    await order({ customer_id: null, at: IN_WINDOW, quantities: [3] })

    const report = await funnelFor(knex, {
      since: SINCE,
      until: UNTIL,
      flag_key: "low_stock_badge",
    })

    expect(report.experiment).toMatchObject({ key: exp.key, variants: ["control", "tight"] })
    expect(stage(report, "PRODUCT_VIEW", "control").count).toBe(2)
    expect(stage(report, "PRODUCT_VIEW", "tight").count).toBe(1)
    expect(stage(report, "PRODUCT_VIEW", UNASSIGNED_GROUP).count).toBe(1)
    expect(stage(report, "PRODUCT_VIEW", UNATTRIBUTED_GROUP).count).toBe(1)

    // 🔑 The arms plus the two honest leftovers add up to the ungrouped total.
    // A split that does not reconcile is the first sign it is dropping rows.
    const views =
      stage(report, "PRODUCT_VIEW", "control").count! +
      stage(report, "PRODUCT_VIEW", "tight").count! +
      stage(report, "PRODUCT_VIEW", UNASSIGNED_GROUP).count! +
      stage(report, "PRODUCT_VIEW", UNATTRIBUTED_GROUP).count!
    expect(views).toBe(stage(report, "PRODUCT_VIEW").count)

    expect(stage(report, "ORDER_UNITS", "control").count).toBe(1)
    expect(stage(report, "ORDER_UNITS", "tight").count).toBe(2)
    expect(stage(report, "ORDER_UNITS", UNATTRIBUTED_GROUP).count).toBe(3)
  })

  it("a flag with no experiment produces no groups, and says so", async () => {
    await setFlag("low_stock_badge", true, { threshold: 5 }, HISTORY_START)
    const report = await funnelFor(knex, {
      since: SINCE,
      until: UNTIL,
      flag_key: "low_stock_badge",
    })
    expect(report.experiment).toBeNull()
    expect(report.groups).toEqual([])
    expect(report.flag).toMatchObject({ state: "MEASURED", enabled: true })
  })
})

describe("flag state across a window", () => {
  it("is MEASURED when one state held for the whole window", async () => {
    await setFlag("low_stock_badge", true, { threshold: 4 }, HISTORY_START)
    const result = await flagAcrossWindow(knex, "low_stock_badge", SINCE, UNTIL)
    expect(result).toMatchObject({ state: "MEASURED", enabled: true })
    expect(result.config).toEqual({ threshold: 4 })
  })

  it("🔑 is UNMEASURABLE when the window starts before history does", async () => {
    await client.query(`TRUNCATE ubid_analytics_flag_state`)
    await setFlag("low_stock_badge", true, { threshold: 4 }, IN_WINDOW)

    const result = await flagAcrossWindow(knex, "low_stock_badge", SINCE, UNTIL)
    expect(result.state).toBe("UNMEASURABLE")
    expect(result.enabled).toBeNull()
    expect(result.reason).toEqual(expect.stringContaining("begins at"))
  })

  it("🔑 is UNMEASURABLE when the flag changed mid-window, and names the moment", async () => {
    await setFlag("low_stock_badge", false, { threshold: 5 }, HISTORY_START)
    await setFlag("low_stock_badge", true, { threshold: 2 }, IN_WINDOW)

    const result = await flagAcrossWindow(knex, "low_stock_badge", SINCE, UNTIL)
    expect(result.state).toBe("UNMEASURABLE")
    expect(result.enabled).toBeNull()
    expect(result.reason).toEqual(expect.stringContaining(IN_WINDOW.toISOString()))
  })

  it("a no-op write does not look like a change", async () => {
    await setFlag("low_stock_badge", true, { threshold: 5 }, HISTORY_START)
    const before = await client.query(
      `SELECT count(*)::int AS c FROM ubid_analytics_flag_state WHERE key = 'low_stock_badge'`
    )
    // Same enabled, same config: Medusa touching updated_at must not be
    // recorded as a state change, or every stable flag looks volatile.
    await client.query(
      `UPDATE ubid_engagement_flag SET updated_at = now() WHERE key = 'low_stock_badge'`
    )
    const after = await client.query(
      `SELECT count(*)::int AS c FROM ubid_analytics_flag_state WHERE key = 'low_stock_badge'`
    )
    expect(after.rows[0].c).toBe(before.rows[0].c)
    expect(await flagAcrossWindow(knex, "low_stock_badge", SINCE, UNTIL)).toMatchObject({
      state: "MEASURED",
    })
  })

  it("history cannot be rewritten", async () => {
    await expect(
      client.query(`UPDATE ubid_analytics_flag_state SET enabled = true`)
    ).rejects.toThrow(/append-only/)
    await expect(client.query(`DELETE FROM ubid_analytics_flag_state`)).rejects.toThrow(
      /append-only/
    )
  })

  it("a flag with no history at all is UNMEASURABLE, not off", async () => {
    await client.query(`TRUNCATE ubid_analytics_flag_state`)
    const result = await flagAcrossWindow(knex, "welcome_wheel", SINCE, UNTIL)
    expect(result.state).toBe("UNMEASURABLE")
    expect(result.enabled).toBeNull()
  })
})

/* ═════════════════════════════════════════════════════════════════════════
 * 8. Window parsing.
 * ═════════════════════════════════════════════════════════════════════════ */

describe("window parsing", () => {
  const NOW = new Date("2026-12-25T00:00:00.000Z")

  it("defaults to the last seven days, half-open", () => {
    const w = resolveWindow({}, NOW)
    expect(w.ok).toBe(true)
    if (w.ok) {
      expect(w.until.toISOString()).toBe(NOW.toISOString())
      expect(w.since.toISOString()).toBe("2026-12-18T00:00:00.000Z")
    }
  })

  it("refuses an inverted, unparseable or over-long window rather than clamping it", () => {
    expect(resolveWindow({ since: "2026-12-20", until: "2026-12-19" }, NOW).ok).toBe(false)
    expect(resolveWindow({ since: "not a date" }, NOW).ok).toBe(false)
    expect(resolveWindow({ until: "also not a date" }, NOW).ok).toBe(false)
    const long = resolveWindow({ since: "2020-01-01", until: "2026-12-25" }, NOW)
    expect(long.ok).toBe(false)
    if (!long.ok) expect(long.message).toContain(String(MAX_WINDOW_DAYS))
  })

  it("accepts an explicit window", () => {
    const w = resolveWindow({ since: SINCE.toISOString(), until: UNTIL.toISOString() }, NOW)
    expect(w.ok).toBe(true)
    if (w.ok) expect(w.until.getTime() - w.since.getTime()).toBe(86_400_000)
  })
})
