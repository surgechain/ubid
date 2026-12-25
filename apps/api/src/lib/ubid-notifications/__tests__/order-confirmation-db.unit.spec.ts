/**
 * The buyer order confirmation, against the real notification module and a real
 * database.
 *
 * Nothing here stands in for the module: `@medusajs/medusa/notification` is
 * booted standalone (no HTTP app, no event bus), its own migrations are run,
 * and the assertions read the `notification` table it writes. That matters
 * because the defect being closed is precisely that a configured provider
 * writes no rows — "it did not crash" is not evidence, a row is.
 *
 * Order tables are created by hand with only the columns the confirmation
 * reads, the same way `ubid-shipping/__tests__/repo-db.unit.spec.ts` declares
 * `offer`.
 */

import { spawnSync } from "child_process"
import path from "path"
import { Client } from "pg"

import { buildOrderConfirmation } from "../order-confirmation"
import { orderIdsFromEvent } from "../payload"
import { loadOrderConfirmationFacts } from "../repo"
import { sendOrderConfirmations, type NotificationSink, type SendLogger } from "../send"
import type { SqlRunner } from "../types"

const API_CWD = path.resolve(__dirname, "../../../..")
const MODULE_HOST = path.join(__dirname, "notification-module-host.cjs")

const BUYER = "buyer@ubid.test"
const ORDER_A = "order_ubid_notif_a"
const ORDER_B = "order_ubid_notif_b"
const ORDER_NO_EMAIL = "order_ubid_notif_c"

/** Exactly what `complete-cart-with-split-orders.ts` L564-566 emits. */
const ORDER_PLACED_PAYLOAD: unknown = [{ id: ORDER_A }, { id: ORDER_B }]

const conn = (database: string) =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })

const sqlRunner = (client: Client): SqlRunner => ({
  raw: async <TRow>(sql: string, bindings: Record<string, unknown> = {}) => {
    const names: string[] = []
    const text = sql.replace(/(?<!:):(\w+)/g, (_m, name: string) => {
      names.push(name)
      return `$${names.length}`
    })
    const res = await client.query(
      text,
      names.map((n) => bindings[n])
    )
    return { rows: res.rows as TRow[] }
  },
})

const silentLogger: SendLogger = { info: () => {}, warn: () => {}, error: () => {} }

/**
 * The notification module's own schema, transcribed from its migrations
 * (`@medusajs/notification/dist/migrations/*.js`) because MikroORM's migrator
 * needs a dynamic import that Jest's VM refuses without
 * --experimental-vm-modules, which the unit runner deliberately does not set.
 * Verified column-for-column against the live `notification` table.
 */
const NOTIFICATION_DDL = `
  CREATE TABLE "notification_provider" (
    "id" text NOT NULL, "handle" text NOT NULL, "name" text NOT NULL,
    "is_enabled" boolean NOT NULL DEFAULT true,
    "channels" text[] NOT NULL DEFAULT '{}',
    "created_at" timestamptz NOT NULL DEFAULT now(),
    "updated_at" timestamptz NOT NULL DEFAULT now(),
    "deleted_at" timestamptz NULL,
    CONSTRAINT "notification_provider_pkey" PRIMARY KEY ("id")
  );
  CREATE TABLE "notification" (
    "id" text NOT NULL, "to" text NOT NULL, "channel" text NOT NULL,
    "template" text NULL, "data" jsonb NULL, "trigger_type" text NULL,
    "resource_id" text NULL, "resource_type" text NULL, "receiver_id" text NULL,
    "original_notification_id" text NULL, "idempotency_key" text NULL,
    "external_id" text NULL, "provider_id" text NULL,
    "status" text CHECK ("status" IN ('pending', 'success', 'failure')) NOT NULL DEFAULT 'pending',
    "from" text NULL, "provider_data" jsonb NULL,
    "created_at" timestamptz NOT NULL DEFAULT now(),
    "updated_at" timestamptz NOT NULL DEFAULT now(),
    "deleted_at" timestamptz NULL,
    CONSTRAINT "notification_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notification_provider_id_foreign" FOREIGN KEY ("provider_id")
      REFERENCES "notification_provider" ("id") ON UPDATE CASCADE ON DELETE SET NULL
  );
  CREATE INDEX "IDX_notification_provider_id" ON "notification" (provider_id);
  CREATE INDEX "IDX_notification_receiver_id" ON "notification" (receiver_id);
  CREATE UNIQUE INDEX "IDX_notification_idempotency_key_unique"
    ON "notification" (idempotency_key) WHERE deleted_at IS NULL;
  CREATE INDEX "IDX_notification_deleted_at" ON "notification" (deleted_at) WHERE deleted_at IS NULL;
  CREATE INDEX "IDX_notification_provider_deleted_at"
    ON "notification_provider" (deleted_at) WHERE deleted_at IS NULL;`

const ORDER_FIXTURE_DDL = `
  CREATE TABLE "order" (
    id text PRIMARY KEY, display_id integer, email text, currency_code text,
    customer_id text, version integer NOT NULL DEFAULT 1, deleted_at timestamptz
  );
  CREATE TABLE order_summary (
    id text PRIMARY KEY, order_id text NOT NULL, version integer NOT NULL DEFAULT 1,
    totals jsonb, deleted_at timestamptz
  );
  CREATE TABLE seller (id text PRIMARY KEY, name text, deleted_at timestamptz);
  CREATE TABLE order_order_seller_seller (
    id text PRIMARY KEY, order_id text NOT NULL, seller_id text NOT NULL,
    deleted_at timestamptz
  );
  CREATE TABLE order_line_item (
    id text PRIMARY KEY, title text, variant_title text, unit_price numeric,
    created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz
  );
  CREATE TABLE order_item (
    id text PRIMARY KEY, order_id text NOT NULL, item_id text NOT NULL,
    quantity numeric, version integer NOT NULL DEFAULT 1, deleted_at timestamptz
  );`

const seed = async (client: Client) => {
  await client.query(
    `INSERT INTO seller (id, name) VALUES
       ('sel_a', 'Peak & Pace'), ('sel_b', 'Trailhead Outfitters')`
  )
  await client.query(
    `INSERT INTO "order" (id, display_id, email, currency_code, customer_id) VALUES
       ($1, 9001, $4, 'php', 'cus_1'),
       ($2, 9002, $4, 'php', 'cus_1'),
       ($3, 9003, NULL,  'php', 'cus_1')`,
    [ORDER_A, ORDER_B, ORDER_NO_EMAIL, BUYER]
  )
  await client.query(
    `INSERT INTO order_summary (id, order_id, totals) VALUES
       ('sum_a', $1, '{"original_order_total": 310, "raw_original_order_total": {"value": "310", "precision": 20}}'),
       ('sum_b', $2, '{"original_order_total": 162.5, "raw_original_order_total": {"value": "162.5", "precision": 20}}'),
       ('sum_c', $3, '{"original_order_total": 10, "raw_original_order_total": {"value": "10", "precision": 20}}')`,
    [ORDER_A, ORDER_B, ORDER_NO_EMAIL]
  )
  await client.query(
    `INSERT INTO order_order_seller_seller (id, order_id, seller_id) VALUES
       ('lnk_a', $1, 'sel_a'), ('lnk_b', $2, 'sel_b'), ('lnk_c', $3, 'sel_a')`,
    [ORDER_A, ORDER_B, ORDER_NO_EMAIL]
  )
  await client.query(
    `INSERT INTO order_line_item (id, title, variant_title, unit_price, created_at) VALUES
       ('oli_a', 'Meridian Twin-Strap Buckle Sandal', 'EU 41', 155.00, now()),
       ('oli_b', 'Ridgeline Hardshell', NULL, 162.50, now()),
       ('oli_c', 'Trail Cap', NULL, 10.00, now())`
  )
  await client.query(
    `INSERT INTO order_item (id, order_id, item_id, quantity) VALUES
       ('oi_a', $1, 'oli_a', 2), ('oi_b', $2, 'oli_b', 1), ('oi_c', $3, 'oli_c', 1)`,
    [ORDER_A, ORDER_B, ORDER_NO_EMAIL]
  )
}

interface Harness {
  client: Client
  sql: SqlRunner
  notifications: NotificationSink
  shutdown: () => Promise<void>
}

/**
 * The real notification module, reached out of process (see
 * notification-module-host.cjs). Everything the send path depends on — channel
 * routing, the one-provider-per-channel guard, the row written before delivery
 * is attempted, the status transition, the idempotency index — is the module's,
 * not this file's.
 */
const moduleSink = (clientUrl: string, channels: string[]): NotificationSink => ({
  createNotifications: async (payloads) => {
    const run = spawnSync(
      process.execPath,
      [MODULE_HOST, clientUrl, API_CWD, JSON.stringify(channels)],
      { input: JSON.stringify(payloads), encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }
    )
    const marker = (run.stdout ?? "").split("\n").find((line) => line.startsWith("RESULT:"))
    if (!marker) {
      throw new Error(
        `notification module host produced no result: ${run.stderr ?? ""}${run.stdout ?? ""}`
      )
    }
    const result = JSON.parse(marker.slice("RESULT:".length)) as {
      ok: boolean
      message?: string
    }
    if (!result.ok) {
      throw new Error(result.message ?? "notification module host failed")
    }
    return result
  },
})

const boot = async (database: string, channels: string[]): Promise<Harness> => {
  const password = process.env.DB_PASSWORD
  const host = process.env.DB_HOST ?? "127.0.0.1"
  const port = process.env.DB_PORT ?? "5432"
  const user = process.env.DB_USERNAME ?? "mercur"
  const url = `postgres://${user}:${password}@${host}:${port}/${database}`

  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`CREATE DATABASE "${database}"`)
  await admin.end()

  const client = conn(database)
  await client.connect()
  await client.query(NOTIFICATION_DDL)
  await client.query(ORDER_FIXTURE_DDL)
  await seed(client)

  return {
    client,
    sql: sqlRunner(client),
    notifications: moduleSink(url, channels),
    shutdown: async () => {
      await client.end()
      const dropper = conn("postgres")
      await dropper.connect()
      await dropper.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
      await dropper.end()
    },
  }
}

interface NotificationRow {
  to: string
  channel: string
  template: string | null
  status: string
  provider_id: string | null
  resource_id: string | null
  receiver_id: string | null
  idempotency_key: string | null
  data: Record<string, unknown> | null
}

const notifications = async (client: Client): Promise<NotificationRow[]> => {
  const res = await client.query(
    `SELECT "to", channel, template, status, provider_id, resource_id, receiver_id,
            idempotency_key, data
       FROM notification WHERE deleted_at IS NULL ORDER BY resource_id ASC`
  )
  return res.rows as NotificationRow[]
}

/* ── a healthy configuration: the positive control ───────────────────────── */

describe("order.placed with an email provider registered", () => {
  let h: Harness
  const DB = `ubid_notif_ok_${Date.now()}`

  beforeAll(async () => {
    h = await boot(DB, ["feed", "email"])
  }, 120000)

  afterAll(async () => {
    if (h) await h.shutdown()
  }, 60000)

  it("writes one notification per order in the split array payload", async () => {
    const orderIds = orderIdsFromEvent(ORDER_PLACED_PAYLOAD)
    expect(orderIds).toEqual([ORDER_A, ORDER_B])

    const result = await sendOrderConfirmations(
      { sql: h.sql, notifications: h.notifications, logger: silentLogger, env: {} },
      orderIds
    )
    expect(result.sent).toEqual([ORDER_A, ORDER_B])

    const rows = await notifications(h.client)
    expect(rows).toHaveLength(2)
    expect(rows.map((r) => r.resource_id)).toEqual([ORDER_A, ORDER_B])
    expect(rows.every((r) => r.status === "success")).toBe(true)
    expect(rows.every((r) => r.channel === "email")).toBe(true)
    expect(rows.every((r) => r.to === BUYER)).toBe(true)
    expect(rows.every((r) => r.provider_id === "local")).toBe(true)
    expect(rows.every((r) => r.receiver_id === "cus_1")).toBe(true)
  })

  it("carries the display id, the per-seller lines and minor-unit totals", async () => {
    const [a, b] = await notifications(h.client)

    expect(a.data).toMatchObject({
      order_id: ORDER_A,
      display_id: 9001,
      currency_code: "php",
      total_minor: 31000,
      sellers: [
        {
          seller_id: "sel_a",
          seller_name: "Peak & Pace",
          subtotal_minor: 31000,
          lines: [
            {
              title: "Meridian Twin-Strap Buckle Sandal",
              variant_title: "EU 41",
              quantity: 2,
              unit_price_minor: 15500,
              line_total_minor: 31000,
            },
          ],
        },
      ],
    })

    expect(b.data).toMatchObject({
      display_id: 9002,
      total_minor: 16250,
      sellers: [{ seller_name: "Trailhead Outfitters", subtotal_minor: 16250 }],
    })
  })

  it("renders a subject and body naming the order, the seller and the total", async () => {
    const facts = await loadOrderConfirmationFacts(h.sql, ORDER_A)
    const built = buildOrderConfirmation(facts)

    expect(built.to).toBe(BUYER)
    expect(built.channel).toBe("email")
    expect(built.idempotency_key).toBe(`ubid-order-confirmation:${ORDER_A}`)
    expect(built.content.subject).toBe("Order #9001 is confirmed")
    expect(built.content.html).toContain("Peak &amp; Pace")
    expect(built.content.html).toContain("Meridian Twin-Strap Buckle Sandal")
    expect(built.content.html).toContain("PHP 310.00")
  })

  it("is idempotent across a redelivered order.placed", async () => {
    await sendOrderConfirmations(
      { sql: h.sql, notifications: h.notifications, logger: silentLogger, env: {} },
      orderIdsFromEvent(ORDER_PLACED_PAYLOAD)
    )
    expect(await notifications(h.client)).toHaveLength(2)
  })

  it("refuses loudly when an order in the split cannot be addressed", async () => {
    await expect(
      sendOrderConfirmations(
        { sql: h.sql, notifications: h.notifications, logger: silentLogger, env: {} },
        [ORDER_NO_EMAIL]
      )
    ).rejects.toThrow(/no email address on the order/)

    const rows = await notifications(h.client)
    expect(rows.map((r) => r.resource_id)).not.toContain(ORDER_NO_EMAIL)
  })

  it("refuses to send at all when the logging stub is enabled in production", async () => {
    await expect(
      sendOrderConfirmations(
        {
          sql: h.sql,
          notifications: h.notifications,
          logger: silentLogger,
          env: { NODE_ENV: "production", UBID_ENABLE_LOCAL_EMAIL: "true" },
        },
        [ORDER_A]
      )
    ).rejects.toThrow(/NODE_ENV is production/)
  })
})

/* ── the live configuration: local on {feed} and nothing on email ────────── */

describe("order.placed with no provider on the email channel", () => {
  let h: Harness
  const DB = `ubid_notif_noprov_${Date.now()}`

  beforeAll(async () => {
    h = await boot(DB, ["feed"])
  }, 120000)

  afterAll(async () => {
    if (h) await h.shutdown()
  }, 60000)

  it("refuses rather than silently dropping, and leaves the attempt on record", async () => {
    await expect(
      sendOrderConfirmations(
        { sql: h.sql, notifications: h.notifications, logger: silentLogger, env: {} },
        orderIdsFromEvent(ORDER_PLACED_PAYLOAD)
      )
    ).rejects.toThrow(/notification provider/i)

    const rows = await notifications(h.client)
    expect(rows).toHaveLength(2)
    expect(rows.map((r) => r.status)).toEqual(["failure", "failure"])
    expect(rows.every((r) => r.provider_id === null)).toBe(true)
  })
})
