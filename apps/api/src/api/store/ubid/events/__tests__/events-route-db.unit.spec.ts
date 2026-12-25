/**
 * POST /store/ubid/events, against a real PostgreSQL.
 *
 * NOT RUN BY THE AUTHOR — written, not executed. The supervisor runs it.
 *
 * This is the one attacker-controlled writer in the engagement engine, so the
 * assertions here are mostly about what it REFUSES. A client-reported view can
 * be farmed — that is a property of views, not a bug to be tested away — and
 * what is testable is the blast radius: one event type and no other, identity
 * from the session and never from the body, a ref that names a real published
 * product, a per-actor hourly cap, one view per product per window, and no 5xx
 * on any path.
 *
 * Mutants this file is built to kill:
 *
 *   1. Forward `body.type` to `recordEvent` → the CHECKIN / SPIN /
 *      MISSION_PROGRESS / WISHLIST_ADD / ADD_TO_CART cases start writing.
 *   2. Read `body.customer_id` → an anonymous caller writes mission progress
 *      onto someone else's account.
 *   3. Drop the product-existence check → a caller mints rows for ids that
 *      were never in the catalogue and parks them in the trending candidate set.
 *   4. Drop the repeat window → holding F5 ranks a shelf.
 *   5. Let the hourly cap fail open when it cannot be counted.
 *
 * The route is driven directly with a container stub; nothing boots.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { POST } from "../route"
import {
  DEFAULT_VIEWS_PER_HOUR,
  SESSION_REF_PATTERN,
  parseViewRequest,
} from "../view"
import { newEventSession } from "../../../../../lib/ubid-engagement/events"
import type { SqlRunner } from "../../../../../lib/ubid-engagement/types"

const MIGRATIONS = path.join(__dirname, "../../../../../../../../ops/migrations")
const DB = `ubid_events_route_test_${Date.now()}`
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

const brokenKnex: SqlRunner = {
  raw: async () => {
    throw new Error("the database is unavailable")
  },
}

const breakingOn = (fragment: string): SqlRunner => ({
  raw: async (sql, binds) => {
    if (sql.includes(fragment)) throw new Error(`cannot read ${fragment}`)
    return knex.raw(sql, binds)
  },
})

const SCHEMA = `
  CREATE TABLE product (
    id text PRIMARY KEY, status text NOT NULL DEFAULT 'draft',
    deleted_at timestamptz);`

const addProduct = (id: string, status = "published", deleted = false) =>
  client.query(
    `INSERT INTO product (id, status, deleted_at) VALUES ($1,$2,$3)`,
    [id, status, deleted ? new Date() : null]
  )

/**
 * Upsert, not update: the reader flags are seeded by their own migrations,
 * which this harness does not apply. An UPDATE would touch zero rows and every
 * "the writer is on" assertion would pass for the wrong reason.
 */
const enableFlag = (key: string) =>
  client.query(
    `INSERT INTO ubid_engagement_flag (key, enabled, config)
     VALUES ($1, true, '{}'::jsonb)
     ON CONFLICT (key) DO UPDATE SET enabled = true`,
    [key]
  )

const GATE_KEYS = [
  "engagement_events",
  "trending_shelf",
  "best_deals_shelf",
  "missions",
]

/** Seed the dedicated switch, which no migration creates. See view.ts. */
const seedRecordingFlag = (config: Record<string, number> = {}) =>
  client.query(
    `INSERT INTO ubid_engagement_flag (key, enabled, config)
     VALUES ('engagement_events', true, $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET enabled = true, config = $1::jsonb`,
    [JSON.stringify(config)]
  )

interface Body {
  enabled?: boolean
  recorded?: boolean
  duplicate?: boolean
  refusal?: string
  message?: string
}

interface Captured {
  statusCode: number
  body: Body
}

const call = async (
  body: unknown,
  opts: { customer_id?: string | null; runner?: SqlRunner } = {}
): Promise<Captured> => {
  const captured: Captured = { statusCode: 200, body: {} }
  const res = {
    status(code: number) {
      captured.statusCode = code
      return this
    },
    json(payload: Body) {
      captured.body = payload
      return this
    },
  }
  const runner = opts.runner ?? knex
  const req = {
    body,
    auth_context: opts.customer_id ? { actor_id: opts.customer_id } : undefined,
    scope: {
      resolve: (key: string) => {
        if (key !== ContainerRegistrationKeys.PG_CONNECTION) {
          throw new Error(`the route asked the container for ${key}`)
        }
        return runner
      },
    },
  }
  await POST(
    req as unknown as AuthenticatedMedusaRequest,
    res as unknown as MedusaResponse
  )
  return captured
}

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

const SESSION = "ubsess_000102030405060708090a0b"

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
  await client.query(`TRUNCATE product, ubid_engagement_event`)
  await client.query(`UPDATE ubid_engagement_flag SET enabled = false`)
  await client.query(`DELETE FROM ubid_engagement_flag WHERE key = ANY($1)`, [
    GATE_KEYS,
  ])
  sqlLog = []
})

describe("the flag gate", () => {
  it("🔑 records nothing while every flag is off, and says so as a success", async () => {
    await addProduct("prod_1")
    const { statusCode, body } = await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_1" },
      { customer_id: "cus_1" }
    )
    expect(statusCode).toBe(202)
    expect(body).toEqual({ enabled: false, recorded: false })
    expect(await events()).toEqual([])
  })

  it("🔑 and reads neither the catalogue nor the event table — one flag lookup", async () => {
    await call({ type: "PRODUCT_VIEW", ref_id: "prod_1" }, { customer_id: "cus_1" })
    const touched = sqlLog.join("\n")
    expect(touched).not.toMatch(/FROM product/)
    expect(touched).not.toMatch(/ubid_engagement_event/)
    expect(sqlLog).toHaveLength(1)
  })

  it("the dedicated engagement_events switch turns it on", async () => {
    await seedRecordingFlag()
    await addProduct("prod_1")
    const { body } = await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_1" },
      { customer_id: "cus_1" }
    )
    expect(body.recorded).toBe(true)
  })

  it("so does a reader surface, because no migration seeds that switch", async () => {
    await enableFlag("trending_shelf")
    await addProduct("prod_1")
    const { body } = await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_1" },
      { customer_id: "cus_1" }
    )
    expect(body.recorded).toBe(true)
  })
})

describe("⛔ one event type, and it is not taken from the body", () => {
  beforeEach(async () => {
    await seedRecordingFlag()
    await addProduct("prod_1")
  })

  it.each([
    "ADD_TO_CART",
    "CHECKIN",
    "SPIN",
    "MISSION_PROGRESS",
    "WISHLIST_ADD",
    "product_view",
    "",
  ])("refuses type %p and writes nothing", async (type) => {
    const { statusCode, body } = await call(
      { type, ref_id: "prod_1" },
      { customer_id: "cus_1" }
    )
    expect(statusCode).toBe(400)
    expect(body.refusal).toBe("UNSUPPORTED_TYPE")
    expect(await events()).toEqual([])
  })

  it("refuses a missing type", async () => {
    const { statusCode } = await call({ ref_id: "prod_1" }, { customer_id: "cus_1" })
    expect(statusCode).toBe(400)
  })

  it("🔑 ADD_TO_CART in particular is refused — it is observed server-side", async () => {
    // If this ever starts writing, the "add to cart" mission is payable by
    // POSTing a JSON body, and the trending shelf's strongest signal becomes
    // a caller's assertion.
    const { statusCode } = await call(
      { type: "ADD_TO_CART", ref_id: "prod_1", ref_type: "product" },
      { customer_id: "cus_1" }
    )
    expect(statusCode).toBe(400)
    expect(await events()).toEqual([])
  })

  it("writes PRODUCT_VIEW with the constant, marked as a client report", async () => {
    await call({ type: "PRODUCT_VIEW", ref_id: "prod_1" }, { customer_id: "cus_1" })
    const [row] = await events()
    expect(row.type).toBe("PRODUCT_VIEW")
    expect(row.ref_type).toBe("product")
    expect(row.ref_id).toBe("prod_1")
    expect(row.metadata.source).toBe("client_report")
  })
})

describe("⛔ identity comes from the session, never from the body", () => {
  beforeEach(async () => {
    await seedRecordingFlag()
    await addProduct("prod_1")
  })

  it("🔑 ignores a customer_id in the body from an anonymous caller", async () => {
    const { body } = await call(
      {
        type: "PRODUCT_VIEW",
        ref_id: "prod_1",
        session_ref: SESSION,
        customer_id: "cus_victim",
      },
      { customer_id: null }
    )
    expect(body.recorded).toBe(true)
    const [row] = await events()
    expect(row.customer_id).toBeNull()
    expect(row.session_ref).toBe(SESSION)
  })

  it("🔑 ignores a customer_id in the body from a signed-in caller too", async () => {
    await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_1", customer_id: "cus_victim" },
      { customer_id: "cus_real" }
    )
    const [row] = await events()
    expect(row.customer_id).toBe("cus_real")
  })

  it("🔑 drops a supplied session reference entirely when the caller is signed in", async () => {
    // The session reference is the ANONYMOUS fallback. Keeping both would let a
    // signed-in caller staple its account onto somebody else's session.
    await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_1", session_ref: SESSION },
      { customer_id: "cus_real" }
    )
    const [row] = await events()
    expect(row.customer_id).toBe("cus_real")
    expect(row.session_ref).toBeNull()
  })
})

describe("⛔ an event with neither a customer nor a session is refused", () => {
  beforeEach(async () => {
    await seedRecordingFlag()
    await addProduct("prod_1")
  })

  it("refuses an anonymous caller with no session reference", async () => {
    const { statusCode, body } = await call({
      type: "PRODUCT_VIEW",
      ref_id: "prod_1",
    })
    expect(statusCode).toBe(400)
    expect(body.refusal).toBe("UNATTRIBUTABLE")
    expect(await events()).toEqual([])
  })

  it.each([
    "nonsense",
    "ubsess_",
    "ubsess_ZZZ102030405060708090a0b",
    "ubsess_000102030405060708090a0b0c",
    "' OR 1=1 --",
  ])("refuses a session reference shaped like %p", async (session_ref) => {
    const { statusCode, body } = await call({
      type: "PRODUCT_VIEW",
      ref_id: "prod_1",
      session_ref,
    })
    expect(statusCode).toBe(400)
    expect(body.refusal).toBe("UNATTRIBUTABLE")
  })

  it("accepts a reference of the shape newEventSession() mints", async () => {
    const session_ref = newEventSession()
    expect(SESSION_REF_PATTERN.test(session_ref)).toBe(true)
    const { body } = await call({
      type: "PRODUCT_VIEW",
      ref_id: "prod_1",
      session_ref,
    })
    expect(body.recorded).toBe(true)
  })
})

describe("⛔ the ref must name a real, published product", () => {
  beforeEach(async () => {
    await seedRecordingFlag()
  })

  it("🔑 refuses an id that is not in the catalogue at all", async () => {
    const { statusCode, body } = await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_invented" },
      { customer_id: "cus_1" }
    )
    expect(statusCode).toBe(404)
    expect(body.refusal).toBe("UNKNOWN_PRODUCT")
    expect(await events()).toEqual([])
  })

  it.each(["draft", "proposed", "rejected"])(
    "refuses a %s product",
    async (status) => {
      await addProduct("prod_1", status)
      const { statusCode } = await call(
        { type: "PRODUCT_VIEW", ref_id: "prod_1" },
        { customer_id: "cus_1" }
      )
      expect(statusCode).toBe(404)
    }
  )

  it("refuses a soft-deleted product", async () => {
    await addProduct("prod_1", "published", true)
    const { statusCode } = await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_1" },
      { customer_id: "cus_1" }
    )
    expect(statusCode).toBe(404)
  })

  it.each(["offer", "variant", "seller", ""])(
    "refuses ref_type %p — product grain only",
    async (ref_type) => {
      await addProduct("prod_1")
      const { statusCode, body } = await call(
        { type: "PRODUCT_VIEW", ref_id: "prod_1", ref_type },
        { customer_id: "cus_1" }
      )
      expect(statusCode).toBe(400)
      expect(body.refusal).toBe("UNSUPPORTED_REF_TYPE")
    }
  )

  it("refuses a missing, empty or over-long ref_id", async () => {
    for (const ref_id of [undefined, "", "   ", "p".repeat(121), 7]) {
      const { statusCode, body } = await call(
        { type: "PRODUCT_VIEW", ref_id },
        { customer_id: "cus_1" }
      )
      expect(statusCode).toBe(400)
      expect(body.refusal).toBe("BAD_REF")
    }
    expect(await events()).toEqual([])
  })
})

describe("the limits on a farmable signal", () => {
  beforeEach(async () => {
    await addProduct("prod_1")
    await addProduct("prod_2")
  })

  it("🔑 one view per actor per product per window — holding F5 reports once", async () => {
    await seedRecordingFlag()
    const first = await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_1" },
      { customer_id: "cus_1" }
    )
    expect(first.body.recorded).toBe(true)

    for (let i = 0; i < 5; i++) {
      const again = await call(
        { type: "PRODUCT_VIEW", ref_id: "prod_1" },
        { customer_id: "cus_1" }
      )
      // Accepted, not an error: the view is real, it is already counted.
      expect(again.statusCode).toBe(202)
      expect(again.body.recorded).toBe(false)
      expect(again.body.duplicate).toBe(true)
    }

    expect(await events()).toHaveLength(1)
  })

  it("the window is per product, so a different product still counts", async () => {
    await seedRecordingFlag()
    await call({ type: "PRODUCT_VIEW", ref_id: "prod_1" }, { customer_id: "cus_1" })
    const { body } = await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_2" },
      { customer_id: "cus_1" }
    )
    expect(body.recorded).toBe(true)
    expect(await events()).toHaveLength(2)
  })

  it("and per actor, so another shopper viewing the same product still counts", async () => {
    await seedRecordingFlag()
    await call({ type: "PRODUCT_VIEW", ref_id: "prod_1" }, { customer_id: "cus_1" })
    const { body } = await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_1" },
      { customer_id: "cus_2" }
    )
    expect(body.recorded).toBe(true)
  })

  it("records again once the repeat window has passed", async () => {
    await seedRecordingFlag({ view_repeat_minutes: 30 })
    await call({ type: "PRODUCT_VIEW", ref_id: "prod_1" }, { customer_id: "cus_1" })
    await client.query(
      `UPDATE ubid_engagement_event SET occurred_at = now() - interval '31 minutes'`
    )
    const { body } = await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_1" },
      { customer_id: "cus_1" }
    )
    expect(body.recorded).toBe(true)
    expect(await events()).toHaveLength(2)
  })

  it("🔑 refuses with 429 once the hourly cap is spent", async () => {
    await seedRecordingFlag({ view_per_actor_per_hour: 2, view_repeat_minutes: 0 })
    for (let i = 0; i < 2; i++) {
      const ok = await call(
        { type: "PRODUCT_VIEW", ref_id: "prod_1" },
        { customer_id: "cus_1" }
      )
      expect(ok.body.recorded).toBe(true)
    }
    const { statusCode, body } = await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_1" },
      { customer_id: "cus_1" }
    )
    expect(statusCode).toBe(429)
    expect(body.refusal).toBe("RATE_LIMITED")
    expect(await events()).toHaveLength(2)
  })

  it("the cap is per actor, not global", async () => {
    await seedRecordingFlag({ view_per_actor_per_hour: 1, view_repeat_minutes: 0 })
    await call({ type: "PRODUCT_VIEW", ref_id: "prod_1" }, { customer_id: "cus_1" })
    const other = await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_1" },
      { customer_id: "cus_2" }
    )
    expect(other.body.recorded).toBe(true)
  })

  it("caps an anonymous session the same way", async () => {
    await seedRecordingFlag({ view_per_actor_per_hour: 1, view_repeat_minutes: 0 })
    await call({ type: "PRODUCT_VIEW", ref_id: "prod_1", session_ref: SESSION })
    const { statusCode } = await call({
      type: "PRODUCT_VIEW",
      ref_id: "prod_2",
      session_ref: SESSION,
    })
    expect(statusCode).toBe(429)
  })

  it("an unconfigured deployment gets the default cap, not a zero one", async () => {
    // The `engagement_events` row does not exist in any migration, so
    // `flagFor` answers with an empty config. A cap of 0 there would refuse
    // every view and look exactly like the defect this change fixes.
    await enableFlag("trending_shelf")
    expect(DEFAULT_VIEWS_PER_HOUR).toBeGreaterThan(0)
    const { body } = await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_1" },
      { customer_id: "cus_1" }
    )
    expect(body.recorded).toBe(true)
  })

  it("🔑 the cap fails CLOSED when it cannot be counted", async () => {
    await seedRecordingFlag()
    const { statusCode, body } = await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_1" },
      { customer_id: "cus_1", runner: breakingOn("count(*)::int AS c") }
    )
    expect(statusCode).toBe(429)
    expect(body.refusal).toBe("RATE_LIMITED")
    expect(await events()).toEqual([])
  })
})

describe("🔑 recording can never break browsing", () => {
  it("answers 202 rather than 500 when the database is unavailable", async () => {
    const { statusCode, body } = await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_1" },
      { customer_id: "cus_1", runner: brokenKnex }
    )
    expect(statusCode).toBe(202)
    expect(body.recorded).toBe(false)
  })

  it("answers 202 when the container cannot resolve a connection", async () => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
    const req = {
      body: { type: "PRODUCT_VIEW", ref_id: "prod_1" },
      auth_context: { actor_id: "cus_1" },
      scope: {
        resolve: () => {
          throw new Error("no pg connection registered")
        },
      },
    }
    await POST(
      req as unknown as AuthenticatedMedusaRequest,
      res as unknown as MedusaResponse
    )
    expect(res.status).toHaveBeenCalledWith(202)
    expect(res.json).toHaveBeenCalledWith({ recorded: false })
  })

  it("answers 202 when the insert itself is refused", async () => {
    await seedRecordingFlag()
    await addProduct("prod_1")
    const { statusCode, body } = await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_1" },
      {
        customer_id: "cus_1",
        runner: breakingOn("INSERT INTO ubid_engagement_event"),
      }
    )
    expect(statusCode).toBe(202)
    expect(body.recorded).toBe(false)
    expect(body.refusal).toBe("NOT_RECORDED")
    expect(await events()).toEqual([])
  })

  it("answers 202, not 404, when the catalogue read fails — unknown is not absent", async () => {
    await seedRecordingFlag()
    await addProduct("prod_1")
    const { statusCode, body } = await call(
      { type: "PRODUCT_VIEW", ref_id: "prod_1" },
      { customer_id: "cus_1", runner: breakingOn("FROM product") }
    )
    expect(statusCode).toBe(202)
    expect(body.refusal).toBe("NOT_RECORDED")
  })

  it("answers on a body that is not an object at all", async () => {
    await seedRecordingFlag()
    for (const body of [null, undefined, "x", 7, []]) {
      const { statusCode } = await call(body, { customer_id: "cus_1" })
      expect([400, 202]).toContain(statusCode)
    }
  })
})

describe("the request reader, in isolation", () => {
  it("never reads customer_id out of the body", () => {
    const parsed = parseViewRequest(
      { type: "PRODUCT_VIEW", ref_id: "p1", customer_id: "cus_victim" },
      { customer_id: null }
    )
    expect(parsed.ok).toBe(false)
    expect(parsed.ok === false && parsed.refusal).toBe("UNATTRIBUTABLE")
  })

  it("trims a ref_id rather than storing padding", () => {
    const parsed = parseViewRequest(
      { type: "PRODUCT_VIEW", ref_id: "  prod_1  " },
      { customer_id: "cus_1" }
    )
    expect(parsed.ok && parsed.view.ref_id).toBe("prod_1")
  })

  it("defaults ref_type to product and accepts it stated explicitly", () => {
    expect(
      parseViewRequest({ type: "PRODUCT_VIEW", ref_id: "p1" }, { customer_id: "c" })
        .ok
    ).toBe(true)
    expect(
      parseViewRequest(
        { type: "PRODUCT_VIEW", ref_id: "p1", ref_type: "product" },
        { customer_id: "c" }
      ).ok
    ).toBe(true)
  })
})
