/**
 * ⛔⛔ NOT RUN BY THE AGENT THAT WROTE IT unless the report says otherwise.
 * The build host is shared. The command is:
 *
 *   cd apps/api && bun run test:unit -- src/lib/ubid-alerts
 *
 * ⛔⛔ NOTHING IS SENT BY THIS SUITE, AND NOTHING CAN BE.
 * The notification sink below is a RECORDER: it appends the payload batch to an
 * array and returns. No provider is constructed, no credential is read, and
 * `notificationProviderPlan` is asserted to register NOTHING on channel `email`
 * for this environment — which is the fail-closed property the whole lane rests
 * on. Every assertion in this file is about a CLAIM ROW or the payload handed to
 * the recorder. There is no delivery here to assert and none is asserted.
 *
 * Phase 10 · the dispatcher, against a real PostgreSQL.
 *
 * 🚨 WHY THIS SUITE EXISTS. Phases 3 and 4 built price-drop, back-in-stock and
 * deal-start alerts and `grep` found no caller for `runAlerts`, `deliverAlerts`
 * or `claimDueDealStarts` anywhere outside their own tests. The rules worked;
 * nothing ran them. So the positive controls below matter as much as the
 * refusals: they are what proves an alert can now actually reach a buyer.
 *
 * The claims under test:
 *   · one movement, one notification, however many passes run
 *   · a cart from September is not an abandoned cart (the bound)
 *   · a withdrawn buyer, or an unreadable preference, hears nothing — and that
 *     is decided BEFORE anything is claimed
 *   · a guest cart is not reminded at all
 *   · no reminder carries a discount, in the payload or in the database
 *   · one lane failing does not cost another lane its alerts
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { notificationProviderPlan } from "../../../modules/ubid-notification/bootstrap"
import { dealCalendarEntry } from "../../ubid-calendar/calendar"
import { subscribeDealStart } from "../../ubid-calendar/repo"
import {
  ABANDONED_CART_FLAG,
  DEFAULT_IDLE_HOURS,
  DEFAULT_MAX_AGE_HOURS,
  cartReminderDedupeKey,
  claimDueCartReminders,
  claimsForCart,
  dueAbandonedCarts,
} from "../abandoned-cart"
import { dispatchAlerts } from "../dispatch"
import { renderCartReminder, renderDealStart } from "../dispatch-message"
import { setOptOut } from "../repo"
import { DEAL_START_FLAG } from "../../ubid-calendar/notify"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_dispatch_test_${Date.now()}`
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
 * database declares them — the cart columns were checked against the running
 * `mercur` database, not inferred from the query. A harness built from the
 * query instead of the schema is how a dead feature passes its own tests.
 */
const SCHEMA = `
  CREATE TABLE customer (
    id text PRIMARY KEY, email text, deleted_at timestamptz);
  CREATE TABLE cart (
    id text PRIMARY KEY, email text, customer_id text, currency_code text,
    completed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz);
  CREATE TABLE cart_line_item (
    id text PRIMARY KEY, cart_id text NOT NULL, title text,
    quantity numeric NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz);

  -- The deal-start lane's positive control needs a real deal, which means the
  -- calendar's whole join. Declared as the live schema declares it, NOT NULLs
  -- included.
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
    updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz);`

const SELLER = "sel_a"
const BUYER = "cus_buyer"
const BUYER_EMAIL = "buyer@example.test"
const OTHER = "cus_other"
const OTHER_EMAIL = "other@example.test"

let seq = 0
const id = (prefix: string) => `${prefix}_${++seq}`

/** A pinned instant. A suite whose verdict depends on how long it ran proves nothing. */
const NOW = new Date("2027-01-05T12:00:00.000Z")
const HOUR = 3_600_000
const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR)

/** The recorder. ⛔ This is the ONLY "sink" in this file. It sends nothing. */
const recorder = () => {
  const batches: Array<Array<Record<string, unknown>>> = []
  return {
    batches,
    all: () => batches.flat(),
    createNotifications: async (data: Array<Record<string, unknown>>) => {
      batches.push(data)
      return {}
    },
  }
}

const quietLogger = () => {
  const lines: string[] = []
  return {
    lines,
    info: (m: string) => lines.push(`info ${m}`),
    warn: (m: string) => lines.push(`warn ${m}`),
    error: (m: string) => lines.push(`error ${m}`),
  }
}

/** No credentials. The provider plan below is asserted to refuse `email`. */
const NO_EMAIL_ENV = { NODE_ENV: "test" }

const dispatch = async (env: Record<string, string> = NO_EMAIL_ENV) => {
  const notifications = recorder()
  const logger = quietLogger()
  const result = await dispatchAlerts(
    { sql: knex, notifications, logger, env },
    NOW
  )
  return { result, notifications, logger }
}

const enableFlag = (key: string, config: Record<string, unknown> = {}) =>
  client.query(
    `UPDATE ubid_engagement_flag
        SET enabled = true, config = COALESCE(config, '{}'::jsonb) || $2::jsonb
      WHERE key = $1`,
    [key, JSON.stringify(config)]
  )

interface CartOpts {
  customer_id?: string | null
  email?: string | null
  /** Hours before NOW that the cart and its lines were last touched. */
  idle_hours: number
  items?: number
  completed?: boolean
  deleted?: boolean
  /** Soft-delete the lines, leaving a cart that only looks non-empty. */
  lines_deleted?: boolean
}

/** A real cart, with real `cart_line_item` rows. */
const aCart = async (opts: CartOpts): Promise<string> => {
  const cart_id = id("cart")
  const touched = ago(opts.idle_hours)
  await client.query(
    `INSERT INTO cart (id, email, customer_id, currency_code, completed_at,
                       created_at, updated_at, deleted_at)
     VALUES ($1,$2,$3,'php',$4,$5,$5,$6)`,
    [
      cart_id,
      opts.email === undefined ? null : opts.email,
      opts.customer_id === undefined ? BUYER : opts.customer_id,
      opts.completed ? touched : null,
      touched,
      opts.deleted ? touched : null,
    ]
  )
  for (let i = 0; i < (opts.items ?? 1); i++) {
    await client.query(
      `INSERT INTO cart_line_item (id, cart_id, title, created_at, updated_at, deleted_at)
       VALUES ($1,$2,$3,$4,$4,$5)`,
      [id("cli"), cart_id, `Item ${i}`, touched, opts.lines_deleted ? touched : null]
    )
  }
  return cart_id
}

/** A deal exactly as C-9's `createFlashDeal` writes one. */
const aDeal = async (starts_at: Date, ends_at: Date): Promise<string> => {
  const product_id = id("prod")
  const offer_id = id("offer")
  const price_list_id = id("plist")
  await client.query(`INSERT INTO product (id, title) VALUES ($1,'A thing')`, [product_id])
  await client.query(
    `INSERT INTO offer (id, seller_id, variant_id, product_id) VALUES ($1,$2,$3,$4)`,
    [offer_id, SELLER, id("variant"), product_id]
  )
  await client.query(
    `INSERT INTO price_list (id, status, starts_at, ends_at, title, description)
     VALUES ($1,'active',$2,$3,$4,'')`,
    [price_list_id, starts_at, ends_at, `Deal ${price_list_id}`]
  )
  const price_id = id("price")
  await client.query(
    `INSERT INTO price (id, price_set_id, currency_code, amount, raw_amount, rules_count, price_list_id)
     VALUES ($1,$2,'php',10, jsonb_build_object('value','10','precision',20), 1, $3)`,
    [price_id, `pset_${offer_id}`, price_list_id]
  )
  await client.query(
    `INSERT INTO price_rule (id, price_id, attribute, value) VALUES ($1,$2,'offer_id',$3)`,
    [id("prule"), price_id, offer_id]
  )
  await client.query(
    `INSERT INTO pricing_price_list_seller_seller (id, price_list_id, seller_id) VALUES ($1,$2,$3)`,
    [id("pllink"), price_list_id, SELLER]
  )
  return price_list_id
}

/**
 * The words a buyer actually reads, with the markup taken out.
 *
 * ⛔ Matched against the TEXT and not the HTML on purpose: the shell's
 * `width="100%"` would satisfy a "contains a percentage" search and let a real
 * percentage claim through unnoticed.
 */
const words = (content: { subject: string; html: string }): string =>
  `${content.subject} ${content.html.replace(/<[^>]*>/g, " ")}`

/** Run a block with one table renamed away, so the read it needs throws. */
const withTableHidden = async (table: string, fn: () => Promise<void>) => {
  await client.query(`ALTER TABLE ${table} RENAME TO ${table}_hidden`)
  try {
    await fn()
  } finally {
    await client.query(`ALTER TABLE ${table}_hidden RENAME TO ${table}`)
  }
}

const reminderRows = async () => {
  const { rows } = await client.query(
    `SELECT * FROM ubid_cart_reminder_notification ORDER BY id ASC`
  )
  return rows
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
    // The flag table first; everything below refuses to apply without it.
    "2026-12-25-ubid-engagement.sql",
    // The opt-out every lane reads lives here, on purpose.
    "2026-12-25-ubid-alerts.sql",
    "2026-12-25-ubid-deal-calendar.sql",
    // ⛔ Applied to a THROWAWAY database only. The real one is untouched.
    "2026-12-25-ubid-alert-dispatch.sql",
  ]) {
    await client.query(fs.readFileSync(path.join(MIGRATIONS, file), "utf8"))
  }
  // 🚨 The migrations' own flag configs, kept so `beforeEach` can restore them.
  // `enableFlag` MERGES into `config` and the merge persists: without this, the
  // test that proves an inverted window selects nothing leaves
  // `max_age_hours: 1` behind and every later pass silently claims nothing.
  // That is exactly the kind of leak that makes a suite agree with a dead
  // feature, so it is undone per test rather than per describe.
  await client.query(
    `CREATE TABLE _flag_defaults AS SELECT key, config FROM ubid_engagement_flag`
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
  // TRUNCATE rather than DELETE: the claim tables' append-only triggers are
  // BEFORE DELETE FOR EACH ROW, which TRUNCATE does not fire.
  await client.query(
    `TRUNCATE ubid_cart_reminder_notification, ubid_deal_start_notification,
              ubid_deal_start_subscription, ubid_alert_notification,
              ubid_alert_subscription, ubid_alert_preference`
  )
  await client.query(
    `TRUNCATE cart_line_item, cart, customer, price_rule, price,
              price_list_rule, price_list, pricing_price_list_seller_seller,
              offer, product, seller`
  )
  await client.query(
    `UPDATE ubid_engagement_flag f
        SET enabled = false, config = d.config
       FROM _flag_defaults d
      WHERE d.key = f.key`
  )
  await client.query(
    `INSERT INTO customer (id, email) VALUES ($1,$2), ($3,$4)`,
    [BUYER, BUYER_EMAIL, OTHER, OTHER_EMAIL]
  )
  await client.query(`INSERT INTO seller (id, name, status) VALUES ($1,'Seller A','open')`, [
    SELLER,
  ])
})

// ───────────────────────────────────────────────────────────────────────────
describe("⛔ nothing in this suite could send anything", () => {
  it("registers NO provider on channel email for this environment", () => {
    const plan = notificationProviderPlan(NO_EMAIL_ENV)
    expect(plan.registered.flatMap((r) => r.channels)).not.toContain("email")
    expect(plan.refused.map((r) => r.channel)).toContain("email")
  })

  it("the harness matches the live cart schema", async () => {
    const cols = async (table: string) => {
      const { rows } = await client.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_name = $1 ORDER BY column_name`,
        [table]
      )
      return rows.map((r) => r.column_name as string)
    }
    // Checked against the running `mercur` database on 2026-12-25.
    expect(await cols("cart")).toEqual(
      expect.arrayContaining([
        "id", "email", "customer_id", "currency_code", "completed_at",
        "updated_at", "deleted_at",
      ])
    )
    expect(await cols("cart_line_item")).toEqual(
      expect.arrayContaining(["id", "cart_id", "updated_at", "deleted_at"])
    )
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("🔑 flags fail closed, per alert type", () => {
  it("claims and sends nothing at all with every flag off", async () => {
    await aCart({ idle_hours: 48 })
    const { result, notifications } = await dispatch()
    expect(result.sent).toEqual([])
    expect(notifications.batches).toEqual([])
    expect(await reminderRows()).toHaveLength(0)
    expect(result.lanes.every((l) => !l.failed)).toBe(true)
  })

  it("a flag that cannot be read is a flag that is off", async () => {
    await aCart({ idle_hours: 48 })
    await withTableHidden("ubid_engagement_flag", async () => {
      const { result, notifications } = await dispatch()
      expect(result.sent).toEqual([])
      expect(notifications.batches).toEqual([])
    })
    expect(await reminderRows()).toHaveLength(0)
  })

  it("the abandoned-cart flag does not switch on the others", async () => {
    await enableFlag(ABANDONED_CART_FLAG)
    await aCart({ idle_hours: 48 })
    const { result } = await dispatch()
    expect(result.lanes.find((l) => l.lane === "abandoned-cart")?.claimed).toBe(1)
    expect(result.lanes.find((l) => l.lane === "deal-start")?.claimed).toBe(0)
    expect(result.lanes.find((l) => l.lane === "price-and-stock")?.claimed).toBe(0)
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("⛔ the abandoned-cart window is bounded at BOTH ends", () => {
  beforeEach(() => enableFlag(ABANDONED_CART_FLAG))

  it("the defaults are 24 hours idle and 7 days old", () => {
    expect(DEFAULT_IDLE_HOURS).toBe(24)
    expect(DEFAULT_MAX_AGE_HOURS).toBe(168)
  })

  it("a cart touched two hours ago has not been abandoned yet", async () => {
    await aCart({ idle_hours: 2 })
    const { result } = await dispatch()
    expect(result.sent).toEqual([])
    expect(await reminderRows()).toHaveLength(0)
  })

  it("🚨 a cart from three months ago is NOT reminded about", async () => {
    // The shape of this database on 2026-12-25: 154 of 158 open carts were last
    // touched more than 30 days ago, 119 of them carrying line items from the
    // 2026-09-02 fixture load. Without the upper bound this is a bulk mail.
    await aCart({ idle_hours: 24 * 90 })
    const { result, notifications } = await dispatch()
    expect(result.sent).toEqual([])
    expect(notifications.batches).toEqual([])
    expect(await reminderRows()).toHaveLength(0)
  })

  it("a cart just outside seven days is refused; just inside is reminded", async () => {
    const stale = await aCart({ idle_hours: 169 })
    const fresh = await aCart({ idle_hours: 167 })
    const { result } = await dispatch()
    expect(result.sent).toHaveLength(1)
    expect(await claimsForCart(knex, stale)).toHaveLength(0)
    expect(await claimsForCart(knex, fresh)).toHaveLength(1)
  })

  it("freshest abandonment first when the limit truncates", async () => {
    await aCart({ idle_hours: 120 })
    const recent = await aCart({ idle_hours: 30 })
    await enableFlag(ABANDONED_CART_FLAG, { max_per_run: 1 })
    const { result } = await dispatch()
    expect(result.sent).toEqual([
      cartReminderDedupeKey(recent, ago(30)),
    ])
  })

  it("an inverted window selects nothing rather than everything", async () => {
    await aCart({ idle_hours: 48 })
    await enableFlag(ABANDONED_CART_FLAG, { idle_hours: 24, max_age_hours: 1 })
    const { result } = await dispatch()
    expect(result.sent).toEqual([])
    expect(await reminderRows()).toHaveLength(0)
  })

  it("adding an item to an old cart is activity, and resets the window", async () => {
    // The cart's own column says 10 days; a line touched an hour ago says the
    // buyer is still in it. `GREATEST` takes the later, so this is too fresh.
    const cart_id = await aCart({ idle_hours: 24 * 10 })
    await client.query(`UPDATE cart_line_item SET updated_at = $2 WHERE cart_id = $1`, [
      cart_id,
      ago(1),
    ])
    const { result } = await dispatch()
    expect(result.sent).toEqual([])
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("⛔ real carts only", () => {
  beforeEach(() => enableFlag(ABANDONED_CART_FLAG))

  it("a completed cart is an order, not an abandonment", async () => {
    await aCart({ idle_hours: 48, completed: true })
    const { result } = await dispatch()
    expect(result.sent).toEqual([])
  })

  it("a deleted cart, and a cart whose lines are deleted, are both empty", async () => {
    await aCart({ idle_hours: 48, deleted: true })
    await aCart({ idle_hours: 48, lines_deleted: true })
    await aCart({ idle_hours: 48, items: 0 })
    const { result } = await dispatch()
    expect(result.sent).toEqual([])
    expect(await reminderRows()).toHaveLength(0)
  })

  it("🔑 a guest cart is not reminded about, even with an email on it", async () => {
    // There is no `ubid_alert_preference` row a guest could withdraw through,
    // and ADR-011 §F-43 records that this build has no consent artefact. An
    // address given to complete a checkout is not an address uBid may market to.
    await aCart({ idle_hours: 48, customer_id: null, email: "guest@example.test" })
    const { result } = await dispatch()
    expect(result.sent).toEqual([])
    expect(await reminderRows()).toHaveLength(0)
  })

  it("a cart whose customer has no address is unaddressable, and said so", async () => {
    await client.query(`UPDATE customer SET email = NULL WHERE id = $1`, [BUYER])
    const cart_id = await aCart({ idle_hours: 48, email: null })
    const decided = await claimDueCartReminders(knex, NOW)
    expect(decided.claimed).toEqual([])
    expect(decided.skipped).toEqual([{ cart_id, reason: "unaddressable" }])
  })

  it("the cart's own email stands in when the account has none", async () => {
    await client.query(`UPDATE customer SET email = NULL WHERE id = $1`, [BUYER])
    await aCart({ idle_hours: 48, email: "on-the-cart@example.test" })
    const { notifications } = await dispatch()
    expect(notifications.all()[0].to).toBe("on-the-cart@example.test")
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("🔑 opt-out is read BEFORE anything is claimed", () => {
  beforeEach(() => enableFlag(ABANDONED_CART_FLAG))

  it("a withdrawn buyer's cart claims nothing and sends nothing", async () => {
    await setOptOut(knex, BUYER, true)
    const cart_id = await aCart({ idle_hours: 48 })
    const { result, notifications } = await dispatch()
    expect(result.sent).toEqual([])
    expect(notifications.batches).toEqual([])
    // The claim is what matters: a withdrawn buyer who opts back in must not
    // inherit a backlog of rows written while they were withdrawn.
    expect(await claimsForCart(knex, cart_id)).toHaveLength(0)
  })

  it("withdrawal is per buyer, not per database", async () => {
    await setOptOut(knex, BUYER, true)
    await aCart({ idle_hours: 48 })
    const theirs = await aCart({ idle_hours: 48, customer_id: OTHER })
    const { result } = await dispatch()
    expect(result.sent).toEqual([cartReminderDedupeKey(theirs, ago(48))])
  })

  it("⛔ an UNREADABLE preference suppresses — it does not pass", async () => {
    await aCart({ idle_hours: 48 })
    await withTableHidden("ubid_alert_preference", async () => {
      const { result, notifications } = await dispatch()
      expect(result.sent).toEqual([])
      expect(notifications.batches).toEqual([])
    })
    expect(await reminderRows()).toHaveLength(0)
  })

  it("opting back in restores the reminder", async () => {
    await setOptOut(knex, BUYER, true)
    await aCart({ idle_hours: 48 })
    expect((await dispatch()).result.sent).toEqual([])
    await setOptOut(knex, BUYER, false)
    expect((await dispatch()).result.sent).toHaveLength(1)
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("🔑 the dedupe holds across runs", () => {
  beforeEach(() => enableFlag(ABANDONED_CART_FLAG))

  it("one abandonment, one notification, however many passes run", async () => {
    const cart_id = await aCart({ idle_hours: 48 })
    const first = await dispatch()
    expect(first.result.sent).toHaveLength(1)
    expect(first.notifications.all()).toHaveLength(1)

    for (let pass = 0; pass < 4; pass++) {
      const again = await dispatch()
      expect(again.result.sent).toEqual([])
      // ⛔ Not merely "sent nothing": the module was never even called.
      expect(again.notifications.batches).toEqual([])
    }
    expect(await claimsForCart(knex, cart_id)).toHaveLength(1)
    expect(await reminderRows()).toHaveLength(1)
  })

  it("the dedupe key names the abandonment, not the pass", async () => {
    const cart_id = await aCart({ idle_hours: 48 })
    const { notifications } = await dispatch()
    const payload = notifications.all()[0]
    const expected = cartReminderDedupeKey(cart_id, ago(48))
    expect(payload.idempotency_key).toBe(expected)
    const row = (await reminderRows())[0]
    // 🔑 The module's own idempotency key IS uBid's dedupe key, not a second
    // opinion that could disagree with it.
    expect(row.dedupe_key).toBe(expected)
  })

  it("a cart touched again is still reminded about only once, ever", async () => {
    const cart_id = await aCart({ idle_hours: 48 })
    expect((await dispatch()).result.sent).toHaveLength(1)

    // A new last-activity reading, so a new dedupe key — but the same cart.
    // `ubid_crn_once_per_cart` refuses, and the pass reports it rather than
    // dying on it.
    await client.query(`UPDATE cart SET updated_at = $2 WHERE id = $1`, [cart_id, ago(30)])
    await client.query(`UPDATE cart_line_item SET updated_at = $2 WHERE cart_id = $1`, [
      cart_id,
      ago(30),
    ])
    const again = await dispatch()
    expect(again.result.sent).toEqual([])
    expect(again.result.lanes.find((l) => l.lane === "abandoned-cart")?.failed).toBeUndefined()
    expect(await claimsForCart(knex, cart_id)).toHaveLength(1)
  })

  it("a reminded cart stops being a candidate at the query, not only at the insert", async () => {
    const cart_id = await aCart({ idle_hours: 48 })
    await dispatch()
    const still = await dueAbandonedCarts(knex, {
      idle_before: ago(DEFAULT_IDLE_HOURS),
      oldest: ago(DEFAULT_MAX_AGE_HOURS),
      limit: 100,
    })
    expect(still.map((c) => c.cart_id)).not.toContain(cart_id)
  })

  it("two concurrent passes claim once between them", async () => {
    await aCart({ idle_hours: 48 })
    const [a, b] = await Promise.all([dispatch(), dispatch()])
    expect(a.result.sent.length + b.result.sent.length).toBe(1)
    expect(await reminderRows()).toHaveLength(1)
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("⛔ a reminder never claims a discount", () => {
  beforeEach(() => enableFlag(ABANDONED_CART_FLAG))

  it("the payload carries no price, no percentage and no code", async () => {
    await aCart({ idle_hours: 48, items: 3 })
    const { notifications } = await dispatch()
    const payload = notifications.all()[0] as Record<string, any>
    expect(payload.data.discount_claimed).toBe(false)
    expect(payload.data).not.toHaveProperty("was_minor")
    expect(payload.data).not.toHaveProperty("discount_pct")
    const body = words(payload.content)
    expect(body).not.toMatch(/%/)
    expect(body).not.toMatch(/₱|PHP/i)
    expect(body).not.toMatch(/\boff\b|coupon|promo|discount|save\b/i)
    // What it DOES say: the count of what is in the cart, which is a fact that
    // was read from `cart_line_item`.
    expect(payload.content.html).toContain("3 items")
  })

  it("the database refuses a reminder row that claims one", async () => {
    await expect(
      client.query(
        `INSERT INTO ubid_cart_reminder_notification
           (dedupe_key, cart_id, customer_id, item_count, last_activity_at, discount_claimed)
         VALUES ('k','cart_x',$1,1,now(),true)`,
        [BUYER]
      )
    ).rejects.toThrow(/ubid_crn_no_discount_ck/)
  })

  it("and refuses a reminder about an empty cart", async () => {
    await expect(
      client.query(
        `INSERT INTO ubid_cart_reminder_notification
           (dedupe_key, cart_id, customer_id, item_count, last_activity_at)
         VALUES ('k2','cart_y',$1,0,now())`,
        [BUYER]
      )
    ).rejects.toThrow(/ubid_crn_items_ck/)
  })

  it("a claim cannot be edited or erased", async () => {
    await aCart({ idle_hours: 48 })
    await dispatch()
    await expect(
      client.query(`UPDATE ubid_cart_reminder_notification SET item_count = 99`)
    ).rejects.toThrow(/append-only/)
    await expect(
      client.query(`DELETE FROM ubid_cart_reminder_notification`)
    ).rejects.toThrow(/append-only/)
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("🔑 a deal start now actually reaches a buyer", () => {
  const STARTED = new Date(NOW.getTime() - 2 * HOUR)
  const ENDS = new Date(NOW.getTime() + 10 * HOUR)

  const watch = async (price_list_id: string, customer_id = BUYER) =>
    subscribeDealStart(
      knex,
      { customer_id, price_list_id },
      await dealCalendarEntry(knex, price_list_id, new Date(STARTED.getTime() - HOUR))
    )

  it("one running deal, one notification, and only once", async () => {
    const deal = await aDeal(STARTED, ENDS)
    await watch(deal)
    await enableFlag(DEAL_START_FLAG)

    const first = await dispatch()
    expect(first.result.sent).toHaveLength(1)
    const payload = first.notifications.all()[0] as Record<string, any>
    expect(payload.to).toBe(BUYER_EMAIL)
    expect(payload.channel).toBe("email")
    expect(payload.resource_type).toBe("ubid_deal_start_subscription")
    // Keyed to the deal's own start instant, to the millisecond.
    expect(payload.idempotency_key).toContain(STARTED.toISOString())

    const again = await dispatch()
    expect(again.result.sent).toEqual([])
    expect(again.notifications.batches).toEqual([])
  })

  it("a deal that has not started yet notifies nothing", async () => {
    const deal = await aDeal(new Date(NOW.getTime() + HOUR), ENDS)
    await watch(deal)
    await enableFlag(DEAL_START_FLAG)
    const { result } = await dispatch()
    expect(result.sent).toEqual([])
  })

  it("a withdrawn buyer is not told a deal started", async () => {
    const deal = await aDeal(STARTED, ENDS)
    await watch(deal)
    await setOptOut(knex, BUYER, true)
    await enableFlag(DEAL_START_FLAG)
    const { result, notifications } = await dispatch()
    expect(result.sent).toEqual([])
    expect(notifications.batches).toEqual([])
    const { rows } = await client.query(`SELECT * FROM ubid_deal_start_notification`)
    expect(rows).toHaveLength(0)
  })

  it("the message quotes two real instants and no discount", () => {
    const content = renderDealStart(
      { price_list_id: "pl", offer_ids: ["o1", "o2"], started_at: STARTED, ends_at: ENDS },
      NOW
    )
    expect(content.html).toContain("2 items")
    expect(content.html).toContain("10 hours")
    expect(words(content)).not.toMatch(/%|₱|\boff\b|discount/i)
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("⛔ one lane failing does not cost another lane its alerts", () => {
  it("a broken cart read is logged and the deal-start lane still sends", async () => {
    const deal = await aDeal(new Date(NOW.getTime() - 2 * HOUR), new Date(NOW.getTime() + HOUR))
    await subscribeDealStart(
      knex,
      { customer_id: BUYER, price_list_id: deal },
      await dealCalendarEntry(knex, deal, new Date(NOW.getTime() - 3 * HOUR))
    )
    await enableFlag(DEAL_START_FLAG)
    await enableFlag(ABANDONED_CART_FLAG)
    await aCart({ idle_hours: 48 })

    await withTableHidden("cart_line_item", async () => {
      const { result, logger } = await dispatch()
      const cartLane = result.lanes.find((l) => l.lane === "abandoned-cart")
      const dealLane = result.lanes.find((l) => l.lane === "deal-start")
      expect(cartLane?.failed).toBeTruthy()
      expect(dealLane?.sent).toHaveLength(1)
      expect(logger.lines.some((l) => l.startsWith("error") && l.includes("abandoned-cart"))).toBe(
        true
      )
    })
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("🔑 a faked provider is refused BEFORE anything is claimed", () => {
  it("production plus the logging provider claims nothing and throws", async () => {
    await enableFlag(ABANDONED_CART_FLAG)
    const cart_id = await aCart({ idle_hours: 48 })
    await expect(
      dispatch({ NODE_ENV: "production", UBID_ENABLE_LOCAL_EMAIL: "true" })
    ).rejects.toThrow(/refusing to send buyer email/)
    // 🔑 The point of asserting it up front: `deliverAlerts` asserts the same
    // thing AFTER claiming, which would burn a claim per buyer and then throw.
    expect(await claimsForCart(knex, cart_id)).toHaveLength(0)
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("the reminder copy", () => {
  it("says how many items, and promises no preference centre that exists", () => {
    const one = renderCartReminder({ cart_id: "c", item_count: 1 })
    expect(one.html).toContain("an item")
    const many = renderCartReminder({ cart_id: "c", item_count: 4 })
    expect(many.html).toContain("4 items")
    // ⛔ ADR-011 §F-43: no preference centre exists, so none is linked to.
    expect(many.html).not.toMatch(/https?:\/\//)
    expect(many.html).toContain("left items in a cart")
  })
})
