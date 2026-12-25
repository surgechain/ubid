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

import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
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

const logged: string[] = []
const logger = {
  warn: (m: string) => logged.push(m),
  error: (m: string) => logged.push(m),
  info: (m: string) => logged.push(m),
}

/**
 * `status` starts UNSET, not 200. Initialising it to 200 meant
 * `expect(status).toBe(200)` asserted this helper's own literal and would pass
 * for a handler that answered nothing at all. Express defaults an unset status
 * to 200 on `res.json`, and so does this.
 */
const call = async (
  handler: (req: any, res: any) => Promise<unknown>,
  customer_id: string | null
): Promise<Captured> => {
  const captured: Captured = { status: 0, body: undefined }
  const res = {
    status(code: number) {
      captured.status = code
      return this
    },
    json(body: unknown) {
      if (captured.status === 0) captured.status = 200
      captured.body = body
      return this
    },
  }
  const req = {
    scope: {
      resolve: (key: string) =>
        key === ContainerRegistrationKeys.LOGGER ? logger : knex,
    },
    auth_context: customer_id ? { actor_id: customer_id } : undefined,
  }
  await handler(req, res)
  return captured
}

/**
 * Collapse the wheel onto a single 100%-CREDIT prize of a known amount.
 *
 * The real resolver uses a CSPRNG and the route cannot be handed a roll, so on
 * the two-prize default wheel most runs draw NOTHING and never grant anything.
 * A test that asserts something about a grant on that wheel is measuring a coin
 * flip. One prize at 1,000,000 ppm makes the outcome certain without faking the
 * draw: `prizeForRoll` returns it for every roll in [0, PPM).
 *
 * The reweight and the delete must share one transaction — the odds-total
 * trigger is deferred to commit, and either statement alone leaves the wheel
 * off 100%.
 */
const certainCredit = async (credit_minor: number) => {
  await client.query("BEGIN")
  try {
    await client.query("DELETE FROM ubid_engagement_prize WHERE id = 'pz_none'")
    await client.query(
      "UPDATE ubid_engagement_prize SET weight_ppm = 1000000, credit_minor = $1 WHERE id = 'pz_win'",
      [credit_minor]
    )
    await client.query("COMMIT")
  } catch (e) {
    await client.query("ROLLBACK")
    throw e
  }
}

/** Add a COUPON prize to the live wheel, odds still totalling 100%. */
const armCouponPrize = async () => {
  await client.query("BEGIN")
  try {
    await client.query(
      "UPDATE ubid_engagement_prize SET weight_ppm = 500000 WHERE id = 'pz_none'"
    )
    await client.query(
      `INSERT INTO ubid_engagement_prize
         (id, wheel_key, label, weight_ppm, prize_type, promotion_code)
       VALUES ('pz_cpn','welcome','20% off your next order',100000,'COUPON','WELCOME20')`
    )
    await client.query("COMMIT")
  } catch (e) {
    await client.query("ROLLBACK")
    throw e
  }
}

const ledgerFor = async (customer_id: string) => {
  const { rows } = await client.query(
    `SELECT id, amount_minor::int AS amount_minor, idempotency_key, reason
       FROM ubid_engagement_ledger_entry WHERE customer_id = $1`,
    [customer_id]
  )
  return rows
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
  logged.length = 0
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

  /**
   * This used to assert `body.spin.replayed === true` — a literal in the
   * handler, unfalsifiable — and that GET's label matched POST's, which held by
   * construction because both read the same row through the same join. What is
   * worth proving is IDENTITY: GET must describe the spin that happened, and
   * must not have taken another one.
   */
  it("describes the same spin the POST took, and takes no second one", async () => {
    await certainCredit(500)
    const first = await call(POST, "cus_replay")
    const { body } = await call(GET, "cus_replay")

    expect(body.spin.spin_id).toBe(first.body.spin_id)
    expect(body.spin.credited_minor).toBe(first.body.credited_minor)
    expect(body.spin.prize.label).toBe(first.body.prize.label)
    expect(body.can_spin).toBe(false)

    const { rows } = await client.query(
      "SELECT count(*)::int AS n FROM ubid_engagement_spin WHERE customer_id = 'cus_replay'"
    )
    expect(rows[0].n).toBe(1)
    expect(await ledgerFor("cus_replay")).toHaveLength(1)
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

  /**
   * `toBeLessThanOrEqual(1)` passed with ZERO ledger rows, and on the default
   * two-prize wheel most runs draw NOTHING, so the old version of this test
   * usually asserted that no grant happened — it could not fail. A 100% CREDIT
   * wheel makes the grant certain, and the count is now exact.
   */
  it("replays the original prize instead of paying twice", async () => {
    await certainCredit(500)
    const first = await call(POST, "cus_twice")
    const second = await call(POST, "cus_twice")

    expect(first.body.replayed).toBe(false)
    expect(second.body.replayed).toBe(true)
    expect(second.body.prize.label).toBe(first.body.prize.label)
    expect(second.body.spin_id).toBe(first.body.spin_id)

    const entries = await ledgerFor("cus_twice")
    expect(entries).toHaveLength(1)
    expect(entries[0].amount_minor).toBe(500)
    expect(entries[0].idempotency_key).toBe(`spin:${first.body.spin_id}`)
  })
})


/**
 * What the buyer is TOLD they were paid, against what the ledger actually paid.
 *
 * The storefront renders `credited_minor` as "₱X has been added to your uBid
 * credit." That is a claim about a ledger row, so every test here checks it
 * against that row and nothing else.
 */
describe("credited_minor is the ledger's amount, not the prize table's", () => {
  it("matches the ledger entry for the spin, on both GET and POST", async () => {
    await certainCredit(500)
    const posted = await call(POST, "cus_truth")
    const got = await call(GET, "cus_truth")

    const { rows } = await client.query(
      `SELECT amount_minor::int AS amount_minor
         FROM ubid_engagement_ledger_entry WHERE idempotency_key = $1`,
      [`spin:${posted.body.spin_id}`]
    )
    expect(rows).toHaveLength(1)
    expect(posted.body.credited_minor).toBe(rows[0].amount_minor)
    expect(got.body.spin.credited_minor).toBe(rows[0].amount_minor)
    expect(rows[0].amount_minor).toBe(500)
  })

  /**
   * Nothing stops a prize row being edited: only `weight_ppm` is guarded, by
   * the odds trigger. An old spin must keep reporting what it paid, and must
   * keep showing the label the buyer actually saw.
   */
  it("keeps reporting the original amount after the prize row is edited", async () => {
    await certainCredit(500)
    const posted = await call(POST, "cus_edited")
    expect(posted.body.credited_minor).toBe(500)

    await client.query(
      `UPDATE ubid_engagement_prize
          SET credit_minor = 999900, label = 'PHP 9999 credit'
        WHERE id = 'pz_win'`
    )

    const got = await call(GET, "cus_edited")
    expect(got.body.spin.credited_minor).toBe(500)
    expect(got.body.spin.prize.credit_minor).toBe(500)
    expect(got.body.spin.prize.label).toBe("PHP 5 credit")

    const replayed = await call(POST, "cus_edited")
    expect(replayed.body.credited_minor).toBe(500)
    expect(replayed.body.prize.label).toBe("PHP 5 credit")

    // The edit must not have conjured a second, larger grant.
    const entries = await ledgerFor("cus_edited")
    expect(entries).toHaveLength(1)
    expect(entries[0].amount_minor).toBe(500)
  })

  /**
   * The state a crash between the spin INSERT and the grant leaves behind: the
   * spin row is committed, no ledger entry exists, and there is no
   * reconciliation job. Reporting the prize table's amount here was the lie —
   * a credit the buyer was told about that no ledger row backs.
   *
   * The ledger is append-only by trigger, so this state is built directly
   * rather than by deleting a grant.
   */
  it("reports nothing credited, then repairs it on the next spin", async () => {
    await certainCredit(500)
    await client.query(
      `INSERT INTO ubid_engagement_spin
         (id, customer_id, wheel_key, period_key, prize_id, roll_ppm, odds_snapshot)
       VALUES ('ubspin_orphan','cus_heal','welcome','welcome','pz_win',0,
               $1::jsonb)`,
      [
        JSON.stringify([
          {
            id: "pz_win",
            label: "PHP 5 credit",
            weight_ppm: 1000000,
            prize_type: "CREDIT",
            credit_minor: 500,
            currency_code: "php",
          },
        ]),
      ]
    )

    const before = await call(GET, "cus_heal")
    expect(before.body.can_spin).toBe(false)
    expect(before.body.spin.spin_id).toBe("ubspin_orphan")
    // Honest: no ledger row, so no credit is claimed.
    expect(before.body.spin.credited_minor).toBeNull()
    expect(await ledgerFor("cus_heal")).toHaveLength(0)

    const healed = await call(POST, "cus_heal")
    expect(healed.body.replayed).toBe(true)
    expect(healed.body.credited_minor).toBe(500)

    const entries = await ledgerFor("cus_heal")
    expect(entries).toHaveLength(1)
    expect(entries[0].amount_minor).toBe(500)
    expect(entries[0].idempotency_key).toBe("spin:ubspin_orphan")

    // And the repair is idempotent — a third request pays nothing further.
    await call(POST, "cus_heal")
    expect(await ledgerFor("cus_heal")).toHaveLength(1)
  })
})

/**
 * A prize nothing can deliver must not be spinnable.
 *
 * `promotion_code` on a prize row names a coupon TEMPLATE, and nothing on the
 * spin path turns it into a code: `couponForSpin` exists in
 * `lib/ubid-coupons/prizes.ts` and is called from nowhere. A COUPON winner
 * would be shown a discount and handed nothing.
 */
describe("a wheel holding a prize nothing can deliver", () => {
  it("can be armed: the database accepts a COUPON prize row", async () => {
    await armCouponPrize()
    const { rows } = await client.query(
      "SELECT prize_type FROM ubid_engagement_prize WHERE id = 'pz_cpn'"
    )
    expect(rows[0].prize_type).toBe("COUPON")
  })

  it("is not published — GET answers closed and logs why", async () => {
    await armCouponPrize()
    const { status, body } = await call(GET, "cus_coupon")

    expect(status).toBe(200)
    expect(body.enabled).toBe(false)
    expect(body.odds).toEqual([])
    expect(body.can_spin).toBe(false)
    // The buyer sees a quiet surface; the operator sees the reason.
    expect(logged.join("\n")).toContain("COUPON")
    expect(logged.join("\n")).toContain("20% off your next order")
  })

  it("is not spun — POST 409s, naming the undeliverable prize", async () => {
    await armCouponPrize()
    const { status, body } = await call(POST, "cus_coupon")

    expect(status).toBe(409)
    expect(body.message).toContain("COUPON")
    expect(body.message).toContain("20% off your next order")

    // Nothing was consumed, so the account keeps its spin for a fixed wheel.
    const { rows } = await client.query(
      "SELECT count(*)::int AS n FROM ubid_engagement_spin"
    )
    expect(rows[0].n).toBe(0)
    expect(await ledgerFor("cus_coupon")).toHaveLength(0)
  })
})
