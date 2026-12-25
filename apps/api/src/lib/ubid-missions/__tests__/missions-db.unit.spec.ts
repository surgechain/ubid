/**
 * ⛔ NOT RUN. This file was written but NOT executed — the build host was shared
 * and under load, so no test, build or Medusa boot was started from here. Every
 * expectation below is a claim about behaviour that has not yet been observed.
 * The supervisor runs it; see the command at the bottom of this header.
 *
 *   cd apps/api && DB_PASSWORD=<pw> npx jest --runInBand \
 *     src/lib/ubid-missions/__tests__/missions-db.unit.spec.ts
 *
 * ── What is under test ───────────────────────────────────────────────────
 *
 * Phase 3 missions, against a real Postgres scratch database with the real
 * migrations applied by hand. The claims that matter are negative ones: a
 * mission pays only when real rows say it was done, only once per period, and
 * never past the day's cap — not even when several claims arrive at once on
 * separate connections. The positive controls prove the silence is the policy
 * working rather than the reader never working at all.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { balanceFor } from "../../ubid-engagement/ledger"
import {
  claimMission,
  dailyCapState,
  missionIdempotencyKey,
} from "../claim"
import { missionCatalog } from "../catalog"
import { countProgress, missionProgressFor } from "../progress"
import { dayKeyFor } from "../period"
import { MissionRejected } from "../errors"
import type { MissionDefinition, SqlRunner } from "../types"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_missions_test_${Date.now()}`
let client: Client

const conn = (database: string) =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })

/** The SqlRunner the libraries take, over one pg client. */
const runnerFor = (c: Client): SqlRunner => ({
  raw: async (sql: string, binds: Record<string, unknown> = {}) => {
    const names: string[] = []
    const text = sql.replace(/(?<!:):(\w+)/g, (_m, name) => {
      names.push(name)
      return `$${names.length}`
    })
    const res = await c.query(text, names.map((n) => binds[n]))
    return { rows: res.rows }
  },
})

let knex: SqlRunner

/**
 * A runner that works normally except for statements touching one table.
 *
 * The all-or-nothing `broken` runner cannot express the failures that matter
 * most: the catalogue reads fine, the flag reads fine, and ONE of the reads
 * behind a number fails. That is the shape of a real partial outage, and it is
 * the shape the fail-closed branches were written for.
 */
const failingOn = (table: string): SqlRunner => ({
  raw: async (sql: string, binds: Record<string, unknown> = {}) => {
    if (sql.includes(table)) {
      throw new Error(`relation "${table}" is unavailable`)
    }
    return knex.raw(sql, binds)
  },
})

/**
 * Only the columns the mission counters touch, of the real Medusa/Mercur
 * tables. The migrations under test do not create these — they are someone
 * else's schema, and the point of reading them is that missions are paid from
 * rows missions do not own.
 */
const SCHEMA = `
  CREATE TABLE customer (
    id text PRIMARY KEY,
    first_name text,
    last_name text,
    email text,
    phone text,
    has_account boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz
  );
  CREATE TABLE customer_address (
    id text PRIMARY KEY,
    customer_id text NOT NULL,
    address_1 text,
    city text,
    country_code text,
    postal_code text,
    phone text,
    deleted_at timestamptz
  );
  CREATE TABLE "order" (
    id text PRIMARY KEY,
    customer_id text,
    status text NOT NULL DEFAULT 'completed',
    created_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz
  );
  CREATE TABLE review (
    id text PRIMARY KEY,
    reference text NOT NULL DEFAULT 'product',
    rating integer NOT NULL DEFAULT 5,
    customer_note text,
    status text NOT NULL DEFAULT 'published',
    created_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz
  );
  CREATE TABLE customer_customer_review_review (
    id text PRIMARY KEY,
    customer_id text NOT NULL,
    review_id text NOT NULL,
    deleted_at timestamptz
  );
  CREATE TABLE order_order_review_review (
    id text PRIMARY KEY,
    order_id text NOT NULL,
    review_id text NOT NULL,
    deleted_at timestamptz
  );`

const CURRENCY = "php"
/** The seeded rewards, restated so a changed migration fails loudly here. */
const BROWSE_REWARD = 50
const CART_REWARD = 50
const WISHLIST_REWARD = 50
const REVIEW_REWARD = 200
const PROFILE_REWARD = 300

let seq = 0
const id = (prefix: string) => `${prefix}_${++seq}`

const AT = new Date("2026-12-25T10:00:00Z")
const TOMORROW = new Date(AT.getTime() + 24 * 3600_000)
const TODAY_KEY = dayKeyFor(AT)

/** Turn the feature on (or off) with a given cap. Upserts, so a deleted row returns. */
const setFlag = async (enabled: boolean, daily_cap_minor = 1000) => {
  await client.query(
    `INSERT INTO ubid_engagement_flag (key, enabled, config)
     VALUES ('missions', $1, jsonb_build_object('daily_cap_minor', $2::bigint))
     ON CONFLICT (key) DO UPDATE
       SET enabled = EXCLUDED.enabled, config = EXCLUDED.config`,
    [enabled, daily_cap_minor]
  )
}

const event = async (
  type: "PRODUCT_VIEW" | "ADD_TO_CART" | "WISHLIST_ADD",
  customer_id: string,
  ref_id: string,
  at: Date = AT
) => {
  await client.query(
    `INSERT INTO ubid_engagement_event (customer_id, type, ref_type, ref_id, occurred_at)
     VALUES ($1, $2, 'product', $3, $4)`,
    [customer_id, type, ref_id, at]
  )
}

/** Five distinct products viewed: the real evidence "browse 5 items" wants. */
const browsedFive = async (customer_id: string, at: Date = AT) => {
  for (let i = 0; i < 5; i++) {
    await event("PRODUCT_VIEW", customer_id, `prod_${i}`, at)
  }
}

/** A review this customer wrote, on this customer's own order. */
const reviewedAnOrder = async (
  customer_id: string,
  opts: {
    at?: Date
    linkCustomer?: boolean
    linkOrder?: boolean
    orderOwner?: string
    /** Who the review module says WROTE it. Defaults to the customer. */
    author?: string
  } = {}
) => {
  const at = opts.at ?? AT
  const order_id = id("order")
  const review_id = id("rev")
  await client.query(
    `INSERT INTO "order" (id, customer_id, created_at) VALUES ($1, $2, $3)`,
    [order_id, opts.orderOwner ?? customer_id, at]
  )
  await client.query(`INSERT INTO review (id, created_at) VALUES ($1, $2)`, [review_id, at])
  if (opts.linkCustomer !== false) {
    await client.query(
      `INSERT INTO customer_customer_review_review (id, customer_id, review_id)
       VALUES ($1, $2, $3)`,
      [id("crr"), opts.author ?? customer_id, review_id]
    )
  }
  if (opts.linkOrder !== false) {
    await client.query(
      `INSERT INTO order_order_review_review (id, order_id, review_id) VALUES ($1, $2, $3)`,
      [id("orr"), order_id, review_id]
    )
  }
  return { order_id, review_id }
}

const seedCustomer = async (
  customer_id: string,
  over: { phone?: string | null; address?: boolean } = {}
) => {
  await client.query(
    `INSERT INTO customer (id, first_name, last_name, email, phone)
     VALUES ($1, 'Ana', 'Dela Cruz', 'ana@example.com', $2)
     ON CONFLICT (id) DO UPDATE SET phone = EXCLUDED.phone`,
    [customer_id, over.phone === undefined ? "+639170000000" : over.phone]
  )
  if (over.address !== false) {
    await client.query(
      `INSERT INTO customer_address (id, customer_id, address_1, city, country_code)
       VALUES ($1, $2, '12 Mabini St', 'Quezon City', 'ph')`,
      [id("addr"), customer_id]
    )
  }
}

const definitionFor = async (key: string): Promise<MissionDefinition> => {
  const found = (await missionCatalog(knex)).find((m) => m.key === key)
  if (!found) throw new Error(`mission ${key} is not in the catalogue`)
  return found
}

const claimCount = async (customer_id: string): Promise<number> => {
  const { rows } = await client.query(
    `SELECT count(*)::int AS c FROM ubid_mission_claim WHERE customer_id = $1`,
    [customer_id]
  )
  return Number(rows[0].c)
}

const ledgerRowsFor = async (customer_id: string) => {
  const { rows } = await client.query(
    `SELECT amount_minor, entry_type, idempotency_key, ref_type
       FROM ubid_engagement_ledger_entry WHERE customer_id = $1 ORDER BY created_at ASC`,
    [customer_id]
  )
  return rows
}

const totalRow = async (customer_id: string, day_key = TODAY_KEY) => {
  const { rows } = await client.query(
    `SELECT claimed_minor::int AS claimed_minor, cap_minor::int AS cap_minor
       FROM ubid_mission_daily_total
      WHERE customer_id = $1 AND day_key = $2::date AND currency_code = $3`,
    [customer_id, day_key, CURRENCY]
  )
  return rows[0] ?? null
}

beforeAll(async () => {
  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`CREATE DATABASE "${DB}"`)
  await admin.end()
  client = conn(DB)
  await client.connect()
  knex = runnerFor(client)
  await client.query(SCHEMA)
  for (const file of [
    "2026-12-25-ubid-engagement.sql",
    "2026-12-25-ubid-missions.sql",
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
  // TRUNCATE rather than DELETE: the claim and ledger tables refuse row
  // deletes by trigger, which is itself asserted further down.
  await client.query(
    `TRUNCATE ubid_mission_claim, ubid_mission_daily_total,
              ubid_engagement_ledger_entry, ubid_engagement_event`
  )
  await client.query(
    `TRUNCATE customer, customer_address, "order", review,
              customer_customer_review_review, order_order_review_review`
  )
  await client.query(`DELETE FROM ubid_mission WHERE key NOT IN
    ('browse_5','cart_1','wishlist_1','review_order','profile_complete')`)
  await setFlag(true)
})

describe("🔒 the catalogue is config, and the migration seeds the plan's missions", () => {
  it("carries the four plan missions plus the add-to-cart one", async () => {
    const keys = (await missionCatalog(knex)).map((m) => m.key)
    expect(keys).toEqual([
      "browse_5",
      "cart_1",
      "wishlist_1",
      "review_order",
      "profile_complete",
    ])
  })

  it("prices them in integer centavos, never a float", async () => {
    for (const m of await missionCatalog(knex)) {
      expect(Number.isSafeInteger(m.reward_minor)).toBe(true)
      expect(m.reward_minor).toBeGreaterThan(0)
      expect(m.currency_code).toBe(CURRENCY)
    }
  })

  it("the database refuses a mission that pays nothing", async () => {
    await expect(
      client.query(
        `INSERT INTO ubid_mission (key, title, target_count, reward_minor, currency_code, period)
         VALUES ('freebie','Pays nothing',1,0,'php','DAY')`
      )
    ).rejects.toThrow()
  })
})

describe("🔒 progress is counted from REAL rows, never from a client counter", () => {
  it("an account that did nothing has no progress and cannot claim", async () => {
    const browse = await definitionFor("browse_5")
    const counted = await countProgress(knex, browse, { customer_id: "cus_zero", at: AT })
    expect(counted).toMatchObject({ progress_count: 0, complete: false, measurable: true })

    const res = await claimMission(knex, {
      customer_id: "cus_zero",
      mission_key: "browse_5",
      at: AT,
    })
    expect(res.granted).toBe(false)
    expect(res.refusal).toBe("INCOMPLETE")
    expect(await claimCount("cus_zero")).toBe(0)
    expect((await balanceFor(knex, "cus_zero", CURRENCY)).balance_minor).toBe(0)
  })

  it("🔑 reloading ONE product five times is one item browsed, not five", async () => {
    for (let i = 0; i < 5; i++) {
      await event("PRODUCT_VIEW", "cus_f5", "prod_same", AT)
    }
    const counted = await countProgress(knex, await definitionFor("browse_5"), {
      customer_id: "cus_f5",
      at: AT,
    })
    expect(counted.progress_count).toBe(1)
    expect(counted.complete).toBe(false)
  })

  it("five DISTINCT products completes it", async () => {
    await browsedFive("cus_five")
    const counted = await countProgress(knex, await definitionFor("browse_5"), {
      customer_id: "cus_five",
      at: AT,
    })
    expect(counted.progress_count).toBe(5)
    expect(counted.complete).toBe(true)
  })

  it("another account's browsing is not this account's progress", async () => {
    await browsedFive("cus_other")
    const counted = await countProgress(knex, await definitionFor("browse_5"), {
      customer_id: "cus_mine",
      at: AT,
    })
    expect(counted.progress_count).toBe(0)
  })

  it("🔑 yesterday's browsing does not complete today's mission", async () => {
    await browsedFive("cus_old", new Date(AT.getTime() - 2 * 24 * 3600_000))
    const counted = await countProgress(knex, await definitionFor("browse_5"), {
      customer_id: "cus_old",
      at: AT,
    })
    expect(counted.progress_count).toBe(0)
    expect(counted.complete).toBe(false)
  })

  it("the wishlist and cart missions read their own event types", async () => {
    await event("WISHLIST_ADD", "cus_w", "prod_a")
    const wishlist = await countProgress(knex, await definitionFor("wishlist_1"), {
      customer_id: "cus_w",
      at: AT,
    })
    expect(wishlist.complete).toBe(true)
    // A wishlist add is not an add-to-cart. The counters do not borrow rows.
    const cart = await countProgress(knex, await definitionFor("cart_1"), {
      customer_id: "cus_w",
      at: AT,
    })
    expect(cart.complete).toBe(false)

    await event("ADD_TO_CART", "cus_w", "prod_a")
    const cartNow = await countProgress(knex, await definitionFor("cart_1"), {
      customer_id: "cus_w",
      at: AT,
    })
    expect(cartNow.complete).toBe(true)
  })

  it("🔑 a review counts only when it is the customer's own, on their own order", async () => {
    const mission = await definitionFor("review_order")

    // Authored by them, but attached to no order: not "review an order".
    await reviewedAnOrder("cus_r1", { linkOrder: false })
    expect(
      (await countProgress(knex, mission, { customer_id: "cus_r1", at: AT })).complete
    ).toBe(false)

    // Attached to an order, but someone else's order.
    await reviewedAnOrder("cus_r2", { orderOwner: "cus_someone_else" })
    expect(
      (await countProgress(knex, mission, { customer_id: "cus_r2", at: AT })).complete
    ).toBe(false)

    // Authored by nobody the review module knows: no author link at all.
    await reviewedAnOrder("cus_r4", { linkCustomer: false })
    expect(
      (await countProgress(knex, mission, { customer_id: "cus_r4", at: AT })).complete
    ).toBe(false)

    // 🔑 On cus_r5's own order, but AUTHORED BY SOMEONE ELSE. The order link
    // alone proves the review is about something they bought; it does not
    // prove they wrote it. Without `crr.customer_id = :c` a seller's reply —
    // or any review another party attached to this order — pays cus_r5 for
    // work they did not do. Note the author link EXISTS here, so an inner
    // join is not enough: the predicate on it is what refuses this row.
    await reviewedAnOrder("cus_r5", { author: "cus_a_stranger" })
    const foreign = await countProgress(knex, mission, {
      customer_id: "cus_r5",
      at: AT,
    })
    expect(foreign.progress_count).toBe(0)
    expect(foreign.complete).toBe(false)
    expect(foreign.measurable).toBe(true)
    // And the stranger who wrote it is not paid for cus_r5's order either.
    expect(
      (await countProgress(knex, mission, { customer_id: "cus_a_stranger", at: AT }))
        .progress_count
    ).toBe(0)

    // Both links, both theirs: this is the real thing.
    await reviewedAnOrder("cus_r3")
    expect(
      (await countProgress(knex, mission, { customer_id: "cus_r3", at: AT })).complete
    ).toBe(true)
  })

  it("🔑 an unreadable count is UNMEASURABLE, not a confident zero", async () => {
    // The rule this module states: "a failed read is not zero and not
    // complete". `complete: false` alone does not distinguish "we checked and
    // they have not done it" from "we could not check", and only the second
    // must block a claim and stay off a surface. `measurable` is the whole
    // difference, so it has to be asserted directly.
    const mission = await definitionFor("browse_5")
    await browsedFive("cus_unreadable")

    // Sanity: with the event table readable this is complete and measurable.
    const ok = await countProgress(knex, mission, {
      customer_id: "cus_unreadable",
      at: AT,
    })
    expect(ok).toMatchObject({ complete: true, measurable: true, progress_count: 5 })

    const blind = await countProgress(failingOn("ubid_engagement_event"), mission, {
      customer_id: "cus_unreadable",
      at: AT,
    })
    expect(blind.measurable).toBe(false)
    expect(blind.complete).toBe(false)
    expect(blind.progress_count).toBe(0)
    // The period key still resolves — the failure is the count, not the clock.
    expect(blind.period_key).toBe(TODAY_KEY)

    // And the claim path turns that into a refusal that names the cause,
    // rather than telling a finished buyer they are INCOMPLETE.
    await setFlag(true)
    const res = await claimMission(failingOn("ubid_engagement_event"), {
      customer_id: "cus_unreadable",
      mission_key: "browse_5",
      at: AT,
    })
    expect(res.granted).toBe(false)
    expect(res.refusal).toBe("PROGRESS_UNAVAILABLE")
    expect((await balanceFor(knex, "cus_unreadable", CURRENCY)).balance_minor).toBe(0)
  })

  it("a soft-deleted review stops counting", async () => {
    const { review_id } = await reviewedAnOrder("cus_rdel")
    await client.query(`UPDATE review SET deleted_at = now() WHERE id = $1`, [review_id])
    expect(
      (await countProgress(knex, await definitionFor("review_order"), {
        customer_id: "cus_rdel",
        at: AT,
      })).complete
    ).toBe(false)
  })

  it("🔑 a profile is complete only when the fields a courier needs are filled", async () => {
    const mission = await definitionFor("profile_complete")

    await seedCustomer("cus_p1", { phone: null })
    expect((await countProgress(knex, mission, { customer_id: "cus_p1", at: AT })).complete)
      .toBe(false)

    await seedCustomer("cus_p2", { phone: "   " })
    expect((await countProgress(knex, mission, { customer_id: "cus_p2", at: AT })).complete)
      .toBe(false)

    await seedCustomer("cus_p3", { address: false })
    expect((await countProgress(knex, mission, { customer_id: "cus_p3", at: AT })).complete)
      .toBe(false)

    await seedCustomer("cus_p4")
    expect((await countProgress(knex, mission, { customer_id: "cus_p4", at: AT })).complete)
      .toBe(true)
  })

  it("🔑 a catalogue row with no counter is UNMEASURABLE, so it can never pay", async () => {
    await client.query(
      `INSERT INTO ubid_mission (key, title, target_count, reward_minor, currency_code, period, enabled)
       VALUES ('mystery','Do something unspecified',1,500,'php','DAY',true)`
    )
    const res = await claimMission(knex, {
      customer_id: "cus_mystery",
      mission_key: "mystery",
      at: AT,
    })
    expect(res.granted).toBe(false)
    expect(res.refusal).toBe("PROGRESS_UNAVAILABLE")
    expect((await balanceFor(knex, "cus_mystery", CURRENCY)).balance_minor).toBe(0)
  })

  it("a mission that is not in the catalogue is simply unknown", async () => {
    const res = await claimMission(knex, {
      customer_id: "cus_x",
      mission_key: "give_me_money",
      at: AT,
    })
    expect(res.refusal).toBe("UNKNOWN_MISSION")
  })

  it("a claim with no account is the caller's mistake, not a refusal", async () => {
    await expect(
      claimMission(knex, { customer_id: "", mission_key: "browse_5", at: AT })
    ).rejects.toThrow(MissionRejected)
  })
})

describe("✅ POSITIVE CONTROL — a genuinely completed mission pays the right amount", () => {
  it("pays exactly the catalogue reward, in centavos, through the ledger", async () => {
    await browsedFive("cus_pos")

    const res = await claimMission(knex, {
      customer_id: "cus_pos",
      mission_key: "browse_5",
      at: AT,
    })

    expect(res.granted).toBe(true)
    expect(res.replayed).toBe(false)
    expect(res.refusal).toBeNull()
    expect(res.reward_minor).toBe(BROWSE_REWARD)
    expect(res.progress_count).toBe(5)
    expect(res.period_key).toBe(TODAY_KEY)

    // The balance is the proof, because it is the sum of the ledger.
    expect((await balanceFor(knex, "cus_pos", CURRENCY)).balance_minor).toBe(BROWSE_REWARD)

    const entries = await ledgerRowsFor("cus_pos")
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      amount_minor: String(BROWSE_REWARD),
      entry_type: "MISSION_REWARD",
      idempotency_key: missionIdempotencyKey("cus_pos", "browse_5", TODAY_KEY),
      ref_type: "mission_claim",
    })

    // The claim keeps the evidence the server counted, as evidence only.
    const { rows } = await client.query(
      `SELECT progress_count, period_key, day_key::text AS day_key, reward_minor::int AS reward_minor
         FROM ubid_mission_claim WHERE customer_id = 'cus_pos'`
    )
    expect(rows[0]).toMatchObject({
      progress_count: 5,
      period_key: TODAY_KEY,
      day_key: TODAY_KEY,
      reward_minor: BROWSE_REWARD,
    })
  })

  it("each completed mission pays its own amount, and they add up", async () => {
    await browsedFive("cus_sum")
    await event("WISHLIST_ADD", "cus_sum", "prod_w")
    await reviewedAnOrder("cus_sum")
    // 50 + 50 + 200 = 300, inside the default 1000 cap.
    for (const key of ["browse_5", "wishlist_1", "review_order"]) {
      const res = await claimMission(knex, { customer_id: "cus_sum", mission_key: key, at: AT })
      expect(res.granted).toBe(true)
    }
    expect((await balanceFor(knex, "cus_sum", CURRENCY)).balance_minor).toBe(
      BROWSE_REWARD + WISHLIST_REWARD + REVIEW_REWARD
    )
  })
})

describe("🔒 a mission pays once per period, and a replay collides", () => {
  it("🔑 a SECOND claim the same day pays nothing more", async () => {
    await browsedFive("cus_once")
    const first = await claimMission(knex, {
      customer_id: "cus_once",
      mission_key: "browse_5",
      at: AT,
    })
    const second = await claimMission(knex, {
      customer_id: "cus_once",
      mission_key: "browse_5",
      at: AT,
    })

    expect(first.granted).toBe(true)
    expect(second.granted).toBe(false)
    expect(second.replayed).toBe(true)
    expect(second.reward_minor).toBe(0)
    expect(second.claim_id).toBe(first.claim_id)

    // One claim, one ledger row, one payment.
    expect(await claimCount("cus_once")).toBe(1)
    expect(await ledgerRowsFor("cus_once")).toHaveLength(1)
    expect((await balanceFor(knex, "cus_once", CURRENCY)).balance_minor).toBe(BROWSE_REWARD)
  })

  it("ten replays in a row still pay once", async () => {
    await browsedFive("cus_spam")
    for (let i = 0; i < 10; i++) {
      await claimMission(knex, { customer_id: "cus_spam", mission_key: "browse_5", at: AT })
    }
    expect((await balanceFor(knex, "cus_spam", CURRENCY)).balance_minor).toBe(BROWSE_REWARD)
    expect(await claimCount("cus_spam")).toBe(1)
  })

  it("🔑 the UNIQUE INDEX — not the code — refuses a second claim row", async () => {
    await expect(
      client.query(
        `INSERT INTO ubid_mission_claim
           (id, customer_id, mission_key, period_key, day_key, reward_minor,
            currency_code, progress_count, idempotency_key)
         VALUES ('c1','cus_dup','browse_5','2026-12-25','2026-12-25',50,'php',5,'k1'),
                ('c2','cus_dup','browse_5','2026-12-25','2026-12-25',50,'php',5,'k2')`
      )
    ).rejects.toThrow()
  })

  it("🔑 the LEDGER refuses a second payment under the same derived key", async () => {
    const key = missionIdempotencyKey("cus_key", "browse_5", TODAY_KEY)
    await client.query(
      `INSERT INTO ubid_engagement_ledger_entry
         (id, customer_id, amount_minor, currency_code, entry_type, idempotency_key)
       VALUES ('ub_1','cus_key',50,'php','MISSION_REWARD',$1)`,
      [key]
    )
    await expect(
      client.query(
        `INSERT INTO ubid_engagement_ledger_entry
           (id, customer_id, amount_minor, currency_code, entry_type, idempotency_key)
         VALUES ('ub_2','cus_key',50,'php','MISSION_REWARD',$1)`,
        [key]
      )
    ).rejects.toThrow()
  })

  it("the key is unique per (customer, mission, period) and nothing else", () => {
    expect(missionIdempotencyKey("cus_1", "browse_5", "2026-12-25")).toBe(
      "mission:cus_1:browse_5:2026-12-25"
    )
    const keys = new Set([
      missionIdempotencyKey("cus_1", "browse_5", "2026-12-25"),
      missionIdempotencyKey("cus_2", "browse_5", "2026-12-25"),
      missionIdempotencyKey("cus_1", "wishlist_1", "2026-12-25"),
      missionIdempotencyKey("cus_1", "browse_5", "2026-12-26"),
    ])
    expect(keys.size).toBe(4)
  })

  it("🔑 the same mission CAN pay again tomorrow", async () => {
    await browsedFive("cus_tom", AT)
    await browsedFive("cus_tom", TOMORROW)

    const today = await claimMission(knex, {
      customer_id: "cus_tom",
      mission_key: "browse_5",
      at: AT,
    })
    const tomorrow = await claimMission(knex, {
      customer_id: "cus_tom",
      mission_key: "browse_5",
      at: TOMORROW,
    })

    expect(today.granted).toBe(true)
    expect(tomorrow.granted).toBe(true)
    expect(tomorrow.period_key).not.toBe(today.period_key)
    expect((await balanceFor(knex, "cus_tom", CURRENCY)).balance_minor).toBe(
      BROWSE_REWARD * 2
    )
    // Two days, two cap rows: the cap resets with the calendar.
    expect(await totalRow("cus_tom", TODAY_KEY)).toMatchObject({ claimed_minor: BROWSE_REWARD })
    expect(await totalRow("cus_tom", dayKeyFor(TOMORROW))).toMatchObject({
      claimed_minor: BROWSE_REWARD,
    })
  })

  it("🔑 a ONCE mission does not pay again tomorrow", async () => {
    await seedCustomer("cus_prof")
    const first = await claimMission(knex, {
      customer_id: "cus_prof",
      mission_key: "profile_complete",
      at: AT,
    })
    const later = await claimMission(knex, {
      customer_id: "cus_prof",
      mission_key: "profile_complete",
      at: TOMORROW,
    })
    expect(first.granted).toBe(true)
    expect(first.period_key).toBe("once")
    expect(later.granted).toBe(false)
    expect(later.replayed).toBe(true)
    expect((await balanceFor(knex, "cus_prof", CURRENCY)).balance_minor).toBe(PROFILE_REWARD)
  })

  it("a claim cannot be edited or deleted afterwards", async () => {
    await browsedFive("cus_imm")
    await claimMission(knex, { customer_id: "cus_imm", mission_key: "browse_5", at: AT })
    await expect(
      client.query(`UPDATE ubid_mission_claim SET reward_minor = 99999 WHERE customer_id = 'cus_imm'`)
    ).rejects.toThrow(/append-only/)
    await expect(
      client.query(`DELETE FROM ubid_mission_claim WHERE customer_id = 'cus_imm'`)
    ).rejects.toThrow(/append-only/)
  })
})

describe("🔒 the daily cap holds, including under parallel claims", () => {
  it("refuses the claim that would cross the cap, and pays nothing for it", async () => {
    await setFlag(true, 60)
    await browsedFive("cus_cap")
    await event("ADD_TO_CART", "cus_cap", "prod_c")

    const first = await claimMission(knex, {
      customer_id: "cus_cap",
      mission_key: "browse_5",
      at: AT,
    })
    const second = await claimMission(knex, {
      customer_id: "cus_cap",
      mission_key: "cart_1",
      at: AT,
    })

    expect(first.granted).toBe(true)
    expect(second.granted).toBe(false)
    expect(second.refusal).toBe("DAILY_CAP_REACHED")

    // 🔑 The refused claim left NOTHING behind: no claim row, no ledger row,
    // no half-counted cap. The statement that would have broken the cap aborted.
    expect(await claimCount("cus_cap")).toBe(1)
    expect((await balanceFor(knex, "cus_cap", CURRENCY)).balance_minor).toBe(BROWSE_REWARD)
    expect(await totalRow("cus_cap")).toMatchObject({ claimed_minor: 50, cap_minor: 60 })
  })

  it("a single mission worth more than the whole cap cannot pay at all", async () => {
    await setFlag(true, 100)
    await reviewedAnOrder("cus_big") // worth 200, cap is 100
    const res = await claimMission(knex, {
      customer_id: "cus_big",
      mission_key: "review_order",
      at: AT,
    })
    expect(res.refusal).toBe("DAILY_CAP_REACHED")
    expect((await balanceFor(knex, "cus_big", CURRENCY)).balance_minor).toBe(0)
  })

  it("a cap of zero pays nobody", async () => {
    await setFlag(true, 0)
    await browsedFive("cus_nocap")
    const res = await claimMission(knex, {
      customer_id: "cus_nocap",
      mission_key: "browse_5",
      at: AT,
    })
    expect(res.refusal).toBe("DAILY_CAP_REACHED")
    expect(await claimCount("cus_nocap")).toBe(0)
  })

  it("🔑 the CONSTRAINT holds the line, not the application", async () => {
    await setFlag(true, 60)
    await browsedFive("cus_ddl")
    await claimMission(knex, { customer_id: "cus_ddl", mission_key: "browse_5", at: AT })
    // Even a direct write cannot push the day past its cap.
    await expect(
      client.query(
        `UPDATE ubid_mission_daily_total SET claimed_minor = 61 WHERE customer_id = 'cus_ddl'`
      )
    ).rejects.toThrow(/ubid_mdt_within_cap_ck/)
  })

  it("🔑 PARALLEL claims on separate connections cannot exceed the cap", async () => {
    // Cap 120; three completed missions worth 50 each. Two can be paid, the
    // third cannot — whichever two get there first.
    await setFlag(true, 120)
    await browsedFive("cus_par")
    await event("ADD_TO_CART", "cus_par", "prod_c")
    await event("WISHLIST_ADD", "cus_par", "prod_w")

    const extras = [conn(DB), conn(DB), conn(DB)]
    try {
      await Promise.all(extras.map((c) => c.connect()))
      const results = await Promise.all(
        ["browse_5", "cart_1", "wishlist_1"].map((mission_key, i) =>
          claimMission(runnerFor(extras[i]), {
            customer_id: "cus_par",
            mission_key,
            at: AT,
          })
        )
      )

      const granted = results.filter((r) => r.granted)
      const refused = results.filter((r) => r.refusal === "DAILY_CAP_REACHED")
      expect(granted).toHaveLength(2)
      expect(refused).toHaveLength(1)
    } finally {
      await Promise.all(extras.map((c) => c.end()))
    }

    // The money is the real assertion: 2 x 50, never 150.
    expect((await balanceFor(knex, "cus_par", CURRENCY)).balance_minor).toBe(100)
    expect(await claimCount("cus_par")).toBe(2)
    expect(await totalRow("cus_par")).toMatchObject({ claimed_minor: 100, cap_minor: 120 })
  })

  it("🔑 the running total never drifts from the claims it counts", async () => {
    await browsedFive("cus_recon")
    await event("WISHLIST_ADD", "cus_recon", "prod_w")
    await claimMission(knex, { customer_id: "cus_recon", mission_key: "browse_5", at: AT })
    await claimMission(knex, { customer_id: "cus_recon", mission_key: "wishlist_1", at: AT })
    // Replays must not move it either.
    await claimMission(knex, { customer_id: "cus_recon", mission_key: "browse_5", at: AT })

    const { rows } = await client.query(
      `SELECT t.claimed_minor::int AS running, v.claimed_minor::int AS derived
         FROM ubid_mission_daily_total t
         JOIN ubid_mission_daily_claimed v
           ON v.customer_id = t.customer_id AND v.day_key = t.day_key
          AND v.currency_code = t.currency_code
        WHERE t.customer_id = 'cus_recon'`
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].running).toBe(rows[0].derived)
    expect(rows[0].running).toBe(BROWSE_REWARD + WISHLIST_REWARD)
  })

  it("reports what is left of the day, failing closed when it cannot read", async () => {
    await setFlag(true, 200)
    await browsedFive("cus_left")
    await claimMission(knex, { customer_id: "cus_left", mission_key: "browse_5", at: AT })
    expect(
      await dailyCapState(knex, { customer_id: "cus_left", currency_code: CURRENCY, at: AT })
    ).toMatchObject({ cap_minor: 200, claimed_minor: 50, remaining_minor: 150 })

    const broken: SqlRunner = { raw: async () => { throw new Error("database is gone") } }
    const state = await dailyCapState(broken, {
      customer_id: "cus_left",
      currency_code: CURRENCY,
      at: AT,
      // The flag is passed in, so the failure under test is the total's read.
      flag: { key: "missions", enabled: true, config: { daily_cap_minor: 200 } },
    })
    expect(state.remaining_minor).toBe(0)
  })
})

describe("🔒 the flag is off: nothing is counted, nothing is paid", () => {
  it("🔑 a completed mission pays nothing while the flag is off", async () => {
    await setFlag(false)
    await browsedFive("cus_off")

    const res = await claimMission(knex, {
      customer_id: "cus_off",
      mission_key: "browse_5",
      at: AT,
    })
    expect(res.granted).toBe(false)
    expect(res.refusal).toBe("FEATURE_OFF")
    expect(await claimCount("cus_off")).toBe(0)
    expect((await balanceFor(knex, "cus_off", CURRENCY)).balance_minor).toBe(0)
    expect(await totalRow("cus_off")).toBeNull()
  })

  it("a MISSING flag row is off too — the gate fails closed", async () => {
    await client.query(`DELETE FROM ubid_engagement_flag WHERE key = 'missions'`)
    await browsedFive("cus_noflag")
    const res = await claimMission(knex, {
      customer_id: "cus_noflag",
      mission_key: "browse_5",
      at: AT,
    })
    expect(res.refusal).toBe("FEATURE_OFF")
    expect((await balanceFor(knex, "cus_noflag", CURRENCY)).balance_minor).toBe(0)
  })
})

describe("🔒 what the storefront is handed", () => {
  it("is the server's own count, its own claimed flag and its own claimable decision", async () => {
    await setFlag(true, 60)
    await browsedFive("cus_view")
    await event("ADD_TO_CART", "cus_view", "prod_c")
    await claimMission(knex, { customer_id: "cus_view", mission_key: "browse_5", at: AT })

    const cap = await dailyCapState(knex, {
      customer_id: "cus_view",
      currency_code: CURRENCY,
      at: AT,
    })
    const missions = await missionProgressFor(knex, {
      customer_id: "cus_view",
      at: AT,
      remaining_minor: cap.remaining_minor,
    })
    const byKey = Object.fromEntries(missions.map((m) => [m.key, m]))

    expect(byKey.browse_5).toMatchObject({
      progress_count: 5,
      complete: true,
      claimed: true,
      claimable: false,
    })
    // Finished, unclaimed — but the day has only 10 centavos left, so the
    // server says it is not claimable rather than letting a button lie.
    expect(byKey.cart_1).toMatchObject({ complete: true, claimed: false, claimable: false })
    expect(byKey.wishlist_1).toMatchObject({
      progress_count: 0,
      complete: false,
      claimable: false,
    })
    // Progress is never shown past the target: "7 of 5" reads as a bug.
    for (const m of missions) {
      expect(m.progress_count).toBeLessThanOrEqual(m.target_count)
    }
  })

  it("🔑 an unreadable claim history reads as ALREADY CLAIMED, never as claimable", async () => {
    // `claimedPeriods` fails closed on purpose: if we cannot tell whether this
    // buyer was already paid, the honest surface is "claimed", not a live
    // button. Failing open here offers a claim the server cannot honour and,
    // on the paths that pay before they check, pays twice.
    await setFlag(true, 1000)
    await browsedFive("cus_blindclaim")
    await event("ADD_TO_CART", "cus_blindclaim", "prod_bc")

    // Positive control: readable history, nothing claimed yet, so claimable.
    const before = await missionProgressFor(knex, {
      customer_id: "cus_blindclaim",
      at: AT,
      remaining_minor: 1000,
    })
    expect(before.find((m) => m.key === "browse_5")).toMatchObject({
      complete: true,
      claimed: false,
      claimable: true,
    })

    // Now only the claim table is unreadable. The catalogue and the counts
    // still work, so this is not the empty-catalogue path.
    const blind = await missionProgressFor(failingOn("ubid_mission_claim"), {
      customer_id: "cus_blindclaim",
      at: AT,
      remaining_minor: 1000,
    })
    expect(blind.length).toBe(before.length)
    expect(blind.length).toBeGreaterThan(0)
    for (const m of blind) {
      expect(m.claimed).toBe(true)
      expect(m.claimable).toBe(false)
    }
    // The completed ones are still reported complete — the uncertainty is
    // about payment, not about what the buyer did.
    expect(blind.find((m) => m.key === "browse_5")).toMatchObject({
      complete: true,
      measurable: true,
      claimed: true,
      claimable: false,
    })
  })

  it("shows nothing it cannot read — an unreadable catalogue is an empty one", async () => {
    const broken: SqlRunner = { raw: async () => { throw new Error("database is gone") } }
    expect(await missionCatalog(broken)).toEqual([])
    expect(
      await missionProgressFor(broken, { customer_id: "cus_any", remaining_minor: 1000 })
    ).toEqual([])
  })
})
