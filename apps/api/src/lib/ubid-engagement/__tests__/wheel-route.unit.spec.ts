/**
 * The wheel's STORE ROUTES, entered the way a browser enters them.
 *
 * Why this file exists: the route and the storefront were written against two
 * different contracts. `GET /store/ubid/wheel` returned `already_spun` and
 * `prize`; the storefront reads `can_spin` and `spin`. Both sides had passing
 * tests, and the result was a wheel that rendered its odds correctly and never
 * showed a Spin button to anybody — signed in or not. Nothing here imports the
 * resolver directly: the assertions are on what the route hands back, because
 * that is the only thing the storefront ever sees.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { GET } from "../../../api/store/ubid/wheel/route"
import { POST } from "../../../api/store/ubid/wheel/spin/route"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_wheel_route_test_${Date.now()}`
let client: Client

const conn = (database: string) =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })

/** Named binds translated the way the app's pg connection does. */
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

type Captured = { status: number; body: any }

const call = async (
  handler: (req: any, res: any) => Promise<unknown>,
  customer_id: string | null
): Promise<Captured> => {
  const captured: Captured = { status: 200, body: undefined }
  const res = {
    status(code: number) {
      captured.status = code
      return this
    },
    json(body: unknown) {
      captured.body = body
      return this
    },
  }
  const req = {
    scope: { resolve: () => knex },
    auth_context: customer_id ? { actor_id: customer_id } : undefined,
  }
  await handler(req, res)
  return captured
}

const enableWheel = (enabled: boolean) =>
  client.query(
    `INSERT INTO ubid_engagement_flag (key, enabled) VALUES ('welcome_wheel', $1)
     ON CONFLICT (key) DO UPDATE SET enabled = EXCLUDED.enabled`,
    [enabled]
  )

beforeAll(async () => {
  const a = conn("postgres")
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()
  client = conn(DB)
  await client.connect()
  for (const f of [
    "2026-12-25-ubid-engagement.sql",
    "2026-12-25-ubid-engagement-rewards.sql",
  ]) {
    await client.query(fs.readFileSync(path.join(MIGRATIONS, f), "utf8"))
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
  await client.query(
    "TRUNCATE ubid_engagement_spin, ubid_engagement_ledger_entry"
  )
  await client.query("TRUNCATE ubid_engagement_prize CASCADE")
  await client.query(
    `INSERT INTO ubid_engagement_prize (id, wheel_key, label, weight_ppm, prize_type, credit_minor, currency_code)
     VALUES ('pz_win','welcome','PHP 5 credit',400000,'CREDIT',500,'php'),
            ('pz_none','welcome','No prize this time',600000,'NOTHING',NULL,NULL)`
  )
  await enableWheel(true)
})

describe("GET /store/ubid/wheel — the contract the storefront reads", () => {
  /**
   * The regression itself. `can_spin` absent means `state.can_spin` is
   * undefined in the browser, which is falsy, which renders "No spin
   * available" to a customer who has a spin waiting.
   */
  it("carries every key WheelState declares, for a signed-in customer", async () => {
    const { body } = await call(GET, "cus_contract")

    for (const key of [
      "enabled",
      "server_now",
      "wheel_key",
      "odds",
      "can_spin",
      "spin",
      "signed_in",
    ]) {
      expect(Object.keys(body)).toContain(key)
    }
    expect(body.can_spin).toBe(true)
    expect(body.signed_in).toBe(true)
    expect(body.spin).toBeNull()
  })

  it("publishes the odds to an anonymous reader but offers no spin", async () => {
    const { status, body } = await call(GET, null)

    expect(status).toBe(200)
    expect(body.enabled).toBe(true)
    // The whole point of the surface: the table is readable before sign-in.
    expect(body.odds).toHaveLength(2)
    expect(body.signed_in).toBe(false)
    expect(body.can_spin).toBe(false)
  })

  /**
   * "Sign in to spin" and "you have already spun" must be distinguishable from
   * the payload alone. Both have can_spin false; only signed_in separates them.
   */
  it("separates a signed-out reader from a spent spin", async () => {
    const anon = await call(GET, null)
    await call(POST, "cus_spent")
    const spent = await call(GET, "cus_spent")

    expect(anon.body.can_spin).toBe(false)
    expect(spent.body.can_spin).toBe(false)
    expect(anon.body.signed_in).toBe(false)
    expect(spent.body.signed_in).toBe(true)
    expect(spent.body.spin).not.toBeNull()
  })

  it("reports a spin already taken as replayed, with its prize", async () => {
    const first = await call(POST, "cus_replay")
    const { body } = await call(GET, "cus_replay")

    expect(body.spin.replayed).toBe(true)
    expect(body.spin.prize.label).toBe(first.body.prize.label)
    expect(body.can_spin).toBe(false)
  })

  it("answers the closed shape — not a 404 — when the flag is off", async () => {
    await enableWheel(false)
    const { status, body } = await call(GET, "cus_flagged")

    expect(status).toBe(200)
    expect(body.enabled).toBe(false)
    expect(body.odds).toEqual([])
    expect(body.can_spin).toBe(false)
    // Still present: the storefront destructures these unconditionally.
    expect(Object.keys(body)).toContain("signed_in")
    expect(Object.keys(body)).toContain("spin")
  })

  /**
   * The route carries an `assertOddsPublishable` guard, but it turns out it can
   * never fire from stored data: the database refuses the write that would
   * create a wheel not totalling 100% in the first place. Asserted here as what
   * actually protects the buyer, so nobody later "simplifies" the DDL believing
   * the application check is the one doing the work.
   */
  it("cannot be given odds that do not total 100% — the database refuses", async () => {
    await expect(
      client.query(
        "UPDATE ubid_engagement_prize SET weight_ppm = 100 WHERE id = 'pz_none'"
      )
    ).rejects.toThrow(/1000000|100%/)

    const { body } = await call(GET, "cus_badodds")
    expect(body.enabled).toBe(true)
    expect(body.odds).toHaveLength(2)
  })
})

describe("POST /store/ubid/wheel/spin — the contract the component reads", () => {
  it("returns SpinOutcome's keys, not already_spun", async () => {
    const { body } = await call(POST, "cus_shape")

    expect(Object.keys(body).sort()).toEqual(
      ["credited_minor", "prize", "replayed", "spin_id"].sort()
    )
    expect(Object.keys(body.prize).sort()).toEqual(
      ["credit_minor", "currency_code", "label", "promotion_code", "prize_type"].sort()
    )
  })

  it("401s an anonymous caller rather than spinning", async () => {
    const { status } = await call(POST, null)
    expect(status).toBe(401)
  })

  it("404s when the flag is off", async () => {
    await enableWheel(false)
    const { status } = await call(POST, "cus_off")
    expect(status).toBe(404)
  })

  it("replays the original prize instead of paying twice", async () => {
    const first = await call(POST, "cus_twice")
    const second = await call(POST, "cus_twice")

    expect(second.body.replayed).toBe(true)
    expect(second.body.prize.label).toBe(first.body.prize.label)

    const { rows } = await client.query(
      "SELECT count(*)::int AS n FROM ubid_engagement_ledger_entry WHERE customer_id = 'cus_twice'"
    )
    expect(rows[0].n).toBeLessThanOrEqual(1)
  })
})
