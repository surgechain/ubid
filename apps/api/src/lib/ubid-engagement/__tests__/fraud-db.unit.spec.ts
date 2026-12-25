/**
 * Phase 2 · the fraud guard, against a real database.
 *
 * ⚠️ NOT RUN. Written, not executed — the host is shared and the supervisor
 * runs the suite.
 *
 * The claim under test is that the caps are enforced by the DATABASE and
 * therefore hold when requests arrive at the same instant. That claim is only
 * worth anything if the test actually creates that instant, so the parallel
 * specs below do two things:
 *
 *   1. they run N separate CONNECTIONS, released from a shared barrier, so the
 *      statements are genuinely in flight together rather than awaited one
 *      after another;
 *   2. they run the NAIVE implementation — `SELECT count(*)`, then `INSERT` if
 *      it looks free — through the identical barrier as a control. The naive
 *      version over-grants every time. If it ever did not, the harness would
 *      not be racing and the guarded result would prove nothing.
 *
 * Positive controls throughout: every "refused" assertion sits beside a
 * "granted" one, because a guard that refuses everything passes a suite full of
 * refusals.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import {
  GUARD_DEFAULTS,
  canHashIdentifiers,
  guardReward,
  guardedSpin,
  hashIdentifier,
  quotaFor,
  releaseQuotas,
  reserveQuotas,
} from "../fraud"
import { RewardRejected } from "../errors"
import { balanceFor } from "../ledger"
import { dayKeyFor } from "../checkin"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_fraud_test_${Date.now()}`
const PEPPER = "test-pepper-at-least-16-chars"

let client: Client
/** Separate connections, so a parallel spec is parallel at the server. */
let racers: Client[] = []

const conn = (database: string) =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })

const runnerFor = (c: Client) => ({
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

let knex: ReturnType<typeof runnerFor>

/**
 * A release gate for N callers.
 *
 * Every caller blocks until the last one arrives, then all of them continue in
 * the same tick. This is what makes "at the same instant" reproducible instead
 * of hopeful.
 */
const barrierFor = (n: number) => {
  let arrived = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  return async () => {
    arrived += 1
    if (arrived >= n) release()
    await gate
  }
}

const HASH_A = "a".repeat(32)
const HASH_B = "b".repeat(32)

beforeAll(async () => {
  process.env.UBID_ENGAGEMENT_HASH_PEPPER = PEPPER

  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`CREATE DATABASE "${DB}"`)
  await admin.end()

  client = conn(DB)
  await client.connect()
  knex = runnerFor(client)

  for (const f of [
    "2026-12-25-ubid-engagement.sql",
    "2026-12-25-ubid-engagement-rewards.sql",
    "2026-12-25-ubid-coupons.sql",
  ]) {
    await client.query(fs.readFileSync(path.join(MIGRATIONS, f), "utf8"))
  }

  // A table for the NAIVE control to over-grant into.
  await client.query(`
    CREATE TABLE naive_counter (
      id bigserial PRIMARY KEY,
      subject text NOT NULL
    )
  `)

  racers = Array.from({ length: 8 }, () => conn(DB))
  await Promise.all(racers.map((c) => c.connect()))
}, 120000)

afterAll(async () => {
  await Promise.all(racers.map((c) => c.end().catch(() => undefined)))
  if (client) await client.end()
  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`DROP DATABASE IF EXISTS "${DB}"`)
  await admin.end()
}, 120000)

beforeEach(async () => {
  process.env.UBID_ENGAGEMENT_HASH_PEPPER = PEPPER
  await client.query(
    "TRUNCATE ubid_engagement_reward_quota, ubid_engagement_spin, ubid_engagement_ledger_entry, naive_counter"
  )
  await client.query("TRUNCATE ubid_engagement_prize CASCADE")
  await client.query("UPDATE ubid_engagement_flag SET enabled = false, config = '{}'::jsonb")
})

// ═══════════════════════════════════════════════════════════════════════
describe("🔒 the cap is a constraint, not a code path", () => {
  it("grants up to the cap — the positive control", async () => {
    for (let i = 1; i <= 3; i++) {
      const d = await reserveQuotas(knex, [
        { scope: "DEVICE", subject: HASH_A, window_key: "day:2026-12-25", cap: 3 },
      ])
      expect(d.allowed).toBe(true)
      expect(d.reserved[0]).toEqual({ scope: "DEVICE", used: i, cap: 3 })
    }
    expect(await quotaFor(knex, "DEVICE", HASH_A, "day:2026-12-25")).toEqual({ used: 3, cap: 3 })
  })

  it("🔑 refuses the one past the cap, and says which scope refused", async () => {
    for (let i = 0; i < 3; i++) {
      await reserveQuotas(knex, [
        { scope: "DEVICE", subject: HASH_A, window_key: "day:2026-12-25", cap: 3 },
      ])
    }
    const refused = await reserveQuotas(knex, [
      { scope: "DEVICE", subject: HASH_A, window_key: "day:2026-12-25", cap: 3 },
    ])
    expect(refused.allowed).toBe(false)
    expect(refused.refused_scope).toBe("DEVICE")
    expect(refused.refused_cap).toBe(3)
    expect(refused.refused_used).toBe(3)
    // And the refusal did not quietly increment anything.
    expect(await quotaFor(knex, "DEVICE", HASH_A, "day:2026-12-25")).toEqual({ used: 3, cap: 3 })
  })

  it("a different subject and a different window have their own counters", async () => {
    await reserveQuotas(knex, [
      { scope: "DEVICE", subject: HASH_A, window_key: "day:2026-12-25", cap: 1 },
    ])
    const otherDevice = await reserveQuotas(knex, [
      { scope: "DEVICE", subject: HASH_B, window_key: "day:2026-12-25", cap: 1 },
    ])
    const otherDay = await reserveQuotas(knex, [
      { scope: "DEVICE", subject: HASH_A, window_key: "day:2026-12-26", cap: 1 },
    ])
    expect(otherDevice.allowed).toBe(true)
    expect(otherDay.allowed).toBe(true)
  })

  it("a cap of zero refuses everything, without a special case for it", async () => {
    const d = await reserveQuotas(knex, [
      { scope: "ACCOUNT", subject: "cus_zero", window_key: "set:welcome", cap: 0 },
    ])
    expect(d.allowed).toBe(false)
    expect(d.refused_scope).toBe("ACCOUNT")
  })

  it("the cap recorded on the bucket is the one that refuses, even if config later rises", async () => {
    await reserveQuotas(knex, [
      { scope: "STACK", subject: "cus_cap", window_key: "day:2026-12-25", cap: 1 },
    ])
    // A later request asking for a bigger cap does not get one: the bucket
    // keeps the number it opened with.
    const later = await reserveQuotas(knex, [
      { scope: "STACK", subject: "cus_cap", window_key: "day:2026-12-25", cap: 99 },
    ])
    expect(later.allowed).toBe(false)
    expect(later.refused_cap).toBe(99)
    expect((await quotaFor(knex, "STACK", "cus_cap", "day:2026-12-25"))?.cap).toBe(1)
  })
})

// ═══════════════════════════════════════════════════════════════════════
describe("🔒 the cap holds under PARALLEL requests", () => {
  const CAP = 3
  const CLIENTS = 8

  it("🔑 exactly `cap` of eight simultaneous requests are granted", async () => {
    const gate = barrierFor(CLIENTS)
    const results = await Promise.all(
      racers.map(async (c) => {
        await gate()
        // One statement, in flight at the same moment as seven others. The row
        // lock inside the UPSERT is what decides the order; nothing here does.
        const r = await c.query(
          `SELECT allowed FROM ubid_engagement_reserve_quotas($1::jsonb)`,
          [
            JSON.stringify([
              { scope_type: "DEVICE", scope_hash: HASH_A, window_key: "day:race", cap: CAP },
            ]),
          ]
        )
        return r.rows[0].allowed === true
      })
    )

    const granted = results.filter(Boolean).length
    expect(granted).toBe(CAP)
    expect(await quotaFor(knex, "DEVICE", HASH_A, "day:race")).toEqual({ used: CAP, cap: CAP })
  }, 30000)

  it("⚠️ CONTROL: the naive check-then-insert OVER-GRANTS through the same barrier", async () => {
    // This is the implementation the guard exists to replace: count the rows,
    // and insert if the count looks under the cap. Every client reads 0 before
    // any client writes, so every client believes it has a slot.
    //
    // If this control ever reports exactly CAP, the barrier is not producing a
    // real race and the spec above proves nothing — so it is asserted, loudly.
    const gate = barrierFor(CLIENTS)
    const results = await Promise.all(
      racers.map(async (c) => {
        const seen = await c.query(
          `SELECT count(*)::int AS n FROM naive_counter WHERE subject = $1`,
          [HASH_B]
        )
        await gate()
        if (seen.rows[0].n >= CAP) return false
        await c.query(`INSERT INTO naive_counter (subject) VALUES ($1)`, [HASH_B])
        return true
      })
    )

    const granted = results.filter(Boolean).length
    expect(granted).toBeGreaterThan(CAP)
    expect(granted).toBe(CLIENTS)

    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM naive_counter WHERE subject = $1`,
      [HASH_B]
    )
    // Eight rewards handed out where three were allowed.
    expect(rows[0].n).toBe(CLIENTS)
  }, 30000)

  it("🔑 two counters taken in crossed order do not deadlock", async () => {
    // The function sorts its requests, so a set of {device, ip} and a set of
    // {ip, device} take the same two rows in the same order. Without that sort
    // these two would be able to hold one row each and wait for the other.
    const pairs = [
      [
        { scope_type: "DEVICE", scope_hash: HASH_A, window_key: "day:cross", cap: 50 },
        { scope_type: "IP", scope_hash: HASH_B, window_key: "day:cross", cap: 50 },
      ],
      [
        { scope_type: "IP", scope_hash: HASH_B, window_key: "day:cross", cap: 50 },
        { scope_type: "DEVICE", scope_hash: HASH_A, window_key: "day:cross", cap: 50 },
      ],
    ]
    const gate = barrierFor(racers.length)
    const outcomes = await Promise.all(
      racers.map(async (c, i) => {
        await gate()
        const r = await c.query(
          `SELECT allowed FROM ubid_engagement_reserve_quotas($1::jsonb)`,
          [JSON.stringify(pairs[i % 2])]
        )
        return r.rows[0].allowed === true
      })
    )
    // No deadlock error, and every request inside the generous cap succeeded.
    expect(outcomes.every(Boolean)).toBe(true)
    expect((await quotaFor(knex, "DEVICE", HASH_A, "day:cross"))?.used).toBe(racers.length)
    expect((await quotaFor(knex, "IP", HASH_B, "day:cross"))?.used).toBe(racers.length)
  }, 30000)

  it("🔑 a set is ALL OR NOTHING: a full IP cap does not burn the device slot", async () => {
    // Fill the IP cap only.
    await reserveQuotas(knex, [
      { scope: "IP", subject: HASH_B, window_key: "day:aon", cap: 1 },
    ])

    const refused = await reserveQuotas(knex, [
      { scope: "DEVICE", subject: HASH_A, window_key: "day:aon", cap: 5 },
      { scope: "IP", subject: HASH_B, window_key: "day:aon", cap: 1 },
    ])
    expect(refused.allowed).toBe(false)
    expect(refused.refused_scope).toBe("IP")
    expect(refused.reserved).toEqual([])

    // The device was never charged for a reward it did not get.
    expect(await quotaFor(knex, "DEVICE", HASH_A, "day:aon")).toBeNull()

    // Positive control: with room on both, both are counted.
    const ok = await reserveQuotas(knex, [
      { scope: "DEVICE", subject: HASH_A, window_key: "day:aon2", cap: 5 },
      { scope: "IP", subject: HASH_B, window_key: "day:aon2", cap: 5 },
    ])
    expect(ok.allowed).toBe(true)
    expect(ok.reserved).toHaveLength(2)
  })
})

// ═══════════════════════════════════════════════════════════════════════
describe("🔒 device and IP are hashed, never stored raw", () => {
  it("🔑 the DATABASE refuses a raw address in a DEVICE or IP counter", async () => {
    await expect(
      client.query(
        `INSERT INTO ubid_engagement_reward_quota (scope_type, scope_hash, window_key, cap, used_count)
         VALUES ('IP', '192.168.1.10', 'day:2026-12-25', 5, 1)`
      )
    ).rejects.toThrow()
    await expect(
      client.query(
        `INSERT INTO ubid_engagement_reward_quota (scope_type, scope_hash, window_key, cap, used_count)
         VALUES ('DEVICE', 'AA:BB:CC:DD:EE:FF', 'day:2026-12-25', 5, 1)`
      )
    ).rejects.toThrow()

    // Positive control: a 128-bit lower-hex HMAC is accepted.
    await expect(
      client.query(
        `INSERT INTO ubid_engagement_reward_quota (scope_type, scope_hash, window_key, cap, used_count)
         VALUES ('IP', $1, 'day:2026-12-25', 5, 1)`,
        [HASH_A]
      )
    ).resolves.toBeDefined()
  })

  it("an account counter may hold a customer id, which is not a secret", async () => {
    await expect(
      client.query(
        `INSERT INTO ubid_engagement_reward_quota (scope_type, scope_hash, window_key, cap, used_count)
         VALUES ('ACCOUNT', 'cus_01H...', 'set:welcome', 1, 1)`
      )
    ).resolves.toBeDefined()
  })

  it("the hash is keyed: the same address under a different pepper is a different subject", () => {
    const a = hashIdentifier("203.0.113.9", "pepper-one-is-long-enough")
    const b = hashIdentifier("203.0.113.9", "pepper-two-is-long-enough")
    expect(a).not.toBe(b)
    expect(a).toMatch(/^[0-9a-f]{32}$/)
    // And it is not the address, nor a prefix of it.
    expect(a).not.toContain("203")
  })

  it("the hash is stable for the same address, or a cap could not be enforced at all", () => {
    expect(hashIdentifier("203.0.113.9", PEPPER)).toBe(hashIdentifier("203.0.113.9", PEPPER))
    expect(hashIdentifier("203.0.113.9", PEPPER)).not.toBe(hashIdentifier("203.0.113.10", PEPPER))
  })

  it("🔑 refuses to hash at all without a pepper, rather than writing a reversible digest", () => {
    // The pepper is a DEFAULTED PARAMETER, and in JavaScript an explicitly
    // passed `undefined` still triggers the default — so `hashIdentifier(v,
    // undefined)` reads the env var this suite sets and proves nothing. The
    // deployment condition being asserted is "no pepper is configured", so the
    // variable is actually removed, and restored afterwards whatever happens.
    const configured = process.env.UBID_ENGAGEMENT_HASH_PEPPER
    delete process.env.UBID_ENGAGEMENT_HASH_PEPPER
    try {
      expect(() => hashIdentifier("203.0.113.9")).toThrow(RewardRejected)
      expect(() => hashIdentifier("203.0.113.9", undefined)).toThrow(RewardRejected)
      expect(canHashIdentifiers()).toBe(false)
      expect(canHashIdentifiers(undefined)).toBe(false)
    } finally {
      process.env.UBID_ENGAGEMENT_HASH_PEPPER = configured
    }
    // A pepper too short to be a key is refused just as hard, and the positive
    // control says the refusal is not simply "always throws".
    expect(() => hashIdentifier("203.0.113.9", "short")).toThrow(/at least 16 characters/)
    expect(canHashIdentifiers("short")).toBe(false)
    expect(canHashIdentifiers(PEPPER)).toBe(true)
    expect(hashIdentifier("203.0.113.9", PEPPER)).toMatch(/^[0-9a-f]{32}$/)
  })
})

// ═══════════════════════════════════════════════════════════════════════
describe("🔒 the kill switch, per feature, failing closed", () => {
  const enableWheel = async (config: Record<string, unknown> = {}) => {
    await client.query(
      `UPDATE ubid_engagement_flag SET enabled = true, config = $1::jsonb WHERE key = 'welcome_wheel'`,
      [JSON.stringify(config)]
    )
  }

  it("🔑 a switched-off feature denies, and counts nothing", async () => {
    const d = await guardReward(knex, "welcome_wheel", {
      customer_id: "cus_off",
      reward_set: "welcome",
      device_token: "dev-1",
      ip_address: "203.0.113.1",
    })
    expect(d.allowed).toBe(false)
    expect(d.reason).toMatch(/switched off/)
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM ubid_engagement_reward_quota`)
    expect(rows[0].n).toBe(0)
  })

  it("positive control: switched on, the same request is granted", async () => {
    await enableWheel()
    const d = await guardReward(knex, "welcome_wheel", {
      customer_id: "cus_on",
      reward_set: "welcome",
      device_token: "dev-1",
      ip_address: "203.0.113.1",
    })
    expect(d.allowed).toBe(true)
    expect(d.reason).toBeNull()
    expect(d.reserved.map((r) => r.scope).sort()).toEqual(["ACCOUNT", "DEVICE", "IP", "STACK"])
  })

  it("an unknown flag key denies, exactly like one that is off", async () => {
    const d = await guardReward(knex, "no_such_feature", {
      customer_id: "cus_x",
      reward_set: "welcome",
    })
    expect(d.allowed).toBe(false)
  })

  it("🔑 denies when the pepper is missing, rather than skipping the device limit", async () => {
    await enableWheel()
    delete process.env.UBID_ENGAGEMENT_HASH_PEPPER
    const d = await guardReward(knex, "welcome_wheel", {
      customer_id: "cus_nopepper",
      reward_set: "welcome",
      device_token: "dev-1",
      ip_address: "203.0.113.1",
    })
    expect(d.allowed).toBe(false)
    expect(d.reason).toMatch(/UBID_ENGAGEMENT_HASH_PEPPER/)
  })

  it("🔑 a request with no device is refused, so 'unknown device' is not the cheapest device", async () => {
    await enableWheel()
    const d = await guardReward(knex, "welcome_wheel", {
      customer_id: "cus_nodev",
      reward_set: "welcome",
      ip_address: "203.0.113.1",
    })
    expect(d.allowed).toBe(false)
    expect(d.reason).toMatch(/no device/)
  })

  it("a feature configured with a device cap of zero stops asking for a device", async () => {
    await enableWheel({ device_rewards_per_day: 0, ip_rewards_per_day: 0 })
    const d = await guardReward(knex, "welcome_wheel", {
      customer_id: "cus_nolimits",
      reward_set: "welcome",
    })
    expect(d.allowed).toBe(true)
    expect(d.reserved.map((r) => r.scope).sort()).toEqual(["ACCOUNT", "STACK"])
  })

  it("switching one feature off does not touch another", async () => {
    await enableWheel()
    await client.query(
      `UPDATE ubid_engagement_flag SET enabled = true WHERE key = 'checkin_streak'`
    )
    await client.query(
      `UPDATE ubid_engagement_flag SET enabled = false WHERE key = 'welcome_wheel'`
    )
    const wheel = await guardReward(knex, "welcome_wheel", {
      customer_id: "cus_split",
      reward_set: "welcome",
      device_token: "d",
      ip_address: "1.1.1.1",
    })
    const checkin = await guardReward(knex, "checkin_streak", {
      customer_id: "cus_split",
      reward_set: "streak",
      device_token: "d",
      ip_address: "1.1.1.1",
    })
    expect(wheel.allowed).toBe(false)
    expect(checkin.allowed).toBe(true)
  })
})

// ═══════════════════════════════════════════════════════════════════════
describe("🔒 one reward set per account, and no stacking past the cap", () => {
  beforeEach(async () => {
    await client.query(
      `UPDATE ubid_engagement_flag SET enabled = true,
         config = '{"account_reward_sets": 1, "stacked_rewards_per_day": 2,
                    "device_rewards_per_day": 10, "ip_rewards_per_day": 20}'::jsonb
       WHERE key = 'welcome_wheel'`
    )
  })

  it("🔑 the second reward set for one account is refused for the life of the account", async () => {
    const first = await guardReward(knex, "welcome_wheel", {
      customer_id: "cus_set",
      reward_set: "welcome",
      device_token: "dev-set",
      ip_address: "203.0.113.5",
    })
    expect(first.allowed).toBe(true)

    // A different day, a different device and a different network: still one
    // account, still one reward set.
    const second = await guardReward(knex, "welcome_wheel", {
      customer_id: "cus_set",
      reward_set: "welcome",
      device_token: "dev-other",
      ip_address: "198.51.100.7",
      at: new Date("2027-03-01T02:00:00Z"),
    })
    expect(second.allowed).toBe(false)
    expect(second.refused_scope).toBe("ACCOUNT")
    expect(second.reason).toMatch(/already had its reward set/)
  })

  it("positive control: a different account gets its own set", async () => {
    await guardReward(knex, "welcome_wheel", {
      customer_id: "cus_set_a",
      reward_set: "welcome",
      device_token: "dev-a",
      ip_address: "203.0.113.5",
    })
    const other = await guardReward(knex, "welcome_wheel", {
      customer_id: "cus_set_b",
      reward_set: "welcome",
      device_token: "dev-b",
      ip_address: "203.0.113.6",
    })
    expect(other.allowed).toBe(true)
  })

  it("🔑 stacking stops at the configured cap for the day", async () => {
    // Two different reward sets, so ACCOUNT is not what refuses.
    const a = await guardReward(knex, "welcome_wheel", {
      customer_id: "cus_stack",
      reward_set: "set-a",
      device_token: "dev-stack",
      ip_address: "203.0.113.8",
    })
    const b = await guardReward(knex, "welcome_wheel", {
      customer_id: "cus_stack",
      reward_set: "set-b",
      device_token: "dev-stack",
      ip_address: "203.0.113.8",
    })
    const c = await guardReward(knex, "welcome_wheel", {
      customer_id: "cus_stack",
      reward_set: "set-c",
      device_token: "dev-stack",
      ip_address: "203.0.113.8",
    })
    expect(a.allowed).toBe(true)
    expect(b.allowed).toBe(true)
    expect(c.allowed).toBe(false)
    expect(c.refused_scope).toBe("STACK")

    // Tomorrow is a new day, which is what "per day" has to mean.
    const tomorrow = await guardReward(knex, "welcome_wheel", {
      customer_id: "cus_stack",
      reward_set: "set-d",
      device_token: "dev-stack",
      ip_address: "203.0.113.8",
      at: new Date(Date.now() + 86_400_000),
    })
    expect(tomorrow.allowed).toBe(true)
  })

  it("the day boundary is the PH calendar day the rest of the engine uses", async () => {
    const at = new Date("2026-12-24T20:00:00Z")
    await guardReward(knex, "welcome_wheel", {
      customer_id: "cus_tz",
      reward_set: "welcome",
      device_token: "dev-tz",
      ip_address: "203.0.113.9",
      at,
    })
    // 20:00 UTC on the 24th is already the 25th in Manila.
    expect(await quotaFor(knex, "STACK", "cus_tz", `day:${dayKeyFor(at)}`)).toEqual({
      used: 1,
      cap: 2,
    })
    expect(dayKeyFor(at)).toBe("2026-12-25")
  })

  it("the defaults are the ones documented, when a flag carries no config", async () => {
    await client.query(
      `UPDATE ubid_engagement_flag SET config = '{}'::jsonb WHERE key = 'welcome_wheel'`
    )
    await guardReward(knex, "welcome_wheel", {
      customer_id: "cus_default",
      reward_set: "welcome",
      device_token: "dev-default",
      ip_address: "203.0.113.11",
    })
    expect(
      (await quotaFor(knex, "DEVICE", hashIdentifier("dev-default", PEPPER), `day:${dayKeyFor(new Date())}`))
        ?.cap
    ).toBe(GUARD_DEFAULTS.device_rewards_per_day)
  })
})

// ═══════════════════════════════════════════════════════════════════════
describe("🔒 a release cannot be used to buy extra slots", () => {
  it("decrements only down to zero, never below", async () => {
    await reserveQuotas(knex, [
      { scope: "DEVICE", subject: HASH_A, window_key: "day:rel", cap: 2 },
    ])
    await releaseQuotas(knex, [{ scope: "DEVICE", subject: HASH_A, window_key: "day:rel" }])
    expect(await quotaFor(knex, "DEVICE", HASH_A, "day:rel")).toEqual({ used: 0, cap: 2 })

    // Release again, with nothing reserved.
    await releaseQuotas(knex, [{ scope: "DEVICE", subject: HASH_A, window_key: "day:rel" }])
    expect(await quotaFor(knex, "DEVICE", HASH_A, "day:rel")).toEqual({ used: 0, cap: 2 })

    // So the cap is still two, not four.
    expect((await reserveQuotas(knex, [{ scope: "DEVICE", subject: HASH_A, window_key: "day:rel", cap: 2 }])).allowed).toBe(true)
    expect((await reserveQuotas(knex, [{ scope: "DEVICE", subject: HASH_A, window_key: "day:rel", cap: 2 }])).allowed).toBe(true)
    expect((await reserveQuotas(knex, [{ scope: "DEVICE", subject: HASH_A, window_key: "day:rel", cap: 2 }])).allowed).toBe(false)
  })

  it("the database itself refuses a negative counter", async () => {
    await expect(
      client.query(
        `INSERT INTO ubid_engagement_reward_quota (scope_type, scope_hash, window_key, cap, used_count)
         VALUES ('STACK', 'cus_neg', 'day:x', 5, -1)`
      )
    ).rejects.toThrow()
  })
})

// ═══════════════════════════════════════════════════════════════════════
describe("🔒 the guarded wheel", () => {
  const seedWheel = async () => {
    await client.query("BEGIN")
    await client.query(
      `INSERT INTO ubid_engagement_prize (id, wheel_key, label, weight_ppm, prize_type, credit_minor, currency_code)
       VALUES ('pz_big','welcome','PHP 5 credit',400000,'CREDIT',500,'php')`
    )
    await client.query(
      `INSERT INTO ubid_engagement_prize (id, wheel_key, label, weight_ppm, prize_type)
       VALUES ('pz_none','welcome','No prize this time',600000,'NOTHING')`
    )
    await client.query("COMMIT")
  }

  beforeEach(async () => {
    await seedWheel()
    await client.query(
      `UPDATE ubid_engagement_flag SET enabled = true,
         config = '{"device_rewards_per_day": 2, "ip_rewards_per_day": 3}'::jsonb
       WHERE key = 'welcome_wheel'`
    )
  })

  it("spins once, behind the guard, and records the HASHES rather than the values", async () => {
    const result = await guardedSpin(knex, {
      customer_id: "cus_g1",
      wheel_key: "welcome",
      period_key: "welcome",
      device_token: "device-token-g1",
      ip_address: "203.0.113.20",
      rollValue: 999_999,
    })
    expect(result.granted).toBe(true)
    expect(result.spin?.prize.id).toBe("pz_big")
    expect((await balanceFor(knex, "cus_g1", "php")).balance_minor).toBe(500)

    const { rows } = await client.query(
      `SELECT device_hash, ip_hash FROM ubid_engagement_spin WHERE customer_id = 'cus_g1'`
    )
    expect(rows[0].device_hash).toMatch(/^[0-9a-f]{32}$/)
    expect(rows[0].ip_hash).toMatch(/^[0-9a-f]{32}$/)
    expect(rows[0].device_hash).not.toBe("device-token-g1")
    expect(rows[0].ip_hash).not.toContain("203.0.113")
  })

  it("🔑 a replay of the same period does not take a second slot", async () => {
    const first = await guardedSpin(knex, {
      customer_id: "cus_g2",
      wheel_key: "welcome",
      period_key: "welcome",
      device_token: "device-g2",
      ip_address: "203.0.113.21",
      rollValue: 999_999,
    })
    const second = await guardedSpin(knex, {
      customer_id: "cus_g2",
      wheel_key: "welcome",
      period_key: "welcome",
      device_token: "device-g2",
      ip_address: "203.0.113.21",
      rollValue: 999_999,
    })
    expect(second.granted).toBe(true)
    expect(second.spin?.replayed).toBe(true)
    expect(second.spin?.spin_id).toBe(first.spin?.spin_id)
    // One payment, and one device slot.
    expect((await balanceFor(knex, "cus_g2", "php")).balance_minor).toBe(500)
    expect(
      (await quotaFor(knex, "DEVICE", hashIdentifier("device-g2", PEPPER), `day:${dayKeyFor(new Date())}`))
        ?.used
    ).toBe(1)
  })

  it("🔑 a shared device is capped even across different accounts", async () => {
    const device = "one-phone-many-accounts"
    const spins = []
    for (const who of ["cus_d1", "cus_d2", "cus_d3"]) {
      spins.push(
        await guardedSpin(knex, {
          customer_id: who,
          wheel_key: "welcome",
          period_key: "welcome",
          device_token: device,
          ip_address: "203.0.113.30",
          rollValue: 999_999,
        })
      )
    }
    expect(spins.map((s) => s.granted)).toEqual([true, true, false])
    expect(spins[2].decision.refused_scope).toBe("DEVICE")
    // The refused account got no spin row and no credit.
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM ubid_engagement_spin WHERE customer_id = 'cus_d3'`
    )
    expect(rows[0].n).toBe(0)
    expect((await balanceFor(knex, "cus_d3", "php")).balance_minor).toBe(0)
  })

  it("🔑 a shared network is capped too, one step wider than the device", async () => {
    // Three different devices on one address; the IP cap is 3.
    for (const [i, who] of ["cus_n1", "cus_n2", "cus_n3"].entries()) {
      const r = await guardedSpin(knex, {
        customer_id: who,
        wheel_key: "welcome",
        period_key: "welcome",
        device_token: `phone-${i}`,
        ip_address: "198.51.100.42",
        rollValue: 0,
      })
      expect(r.granted).toBe(true)
    }
    const fourth = await guardedSpin(knex, {
      customer_id: "cus_n4",
      wheel_key: "welcome",
      period_key: "welcome",
      device_token: "phone-4",
      ip_address: "198.51.100.42",
      rollValue: 0,
    })
    expect(fourth.granted).toBe(false)
    expect(fourth.decision.refused_scope).toBe("IP")
  })

  it("the guard refusing never writes a spin, so the odds stay what they are", async () => {
    await client.query(`UPDATE ubid_engagement_flag SET enabled = false WHERE key = 'welcome_wheel'`)
    const r = await guardedSpin(knex, {
      customer_id: "cus_killed",
      wheel_key: "welcome",
      period_key: "welcome",
      device_token: "d",
      ip_address: "203.0.113.40",
      rollValue: 999_999,
    })
    expect(r.granted).toBe(false)
    expect(r.spin).toBeNull()
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM ubid_engagement_spin`)
    expect(rows[0].n).toBe(0)
  })

  it("⛔ nothing on the guarded path reads an order or a payment", () => {
    // The schema is the real guarantee — there is no order column on a spin or
    // on a quota — but the source is asserted too, because a column is easy to
    // add and this is the rule the plan refuses to bend.
    const source = fs.readFileSync(path.join(__dirname, "../fraud.ts"), "utf8")
    expect(source).not.toMatch(/\border_id\b/)
    expect(source).not.toMatch(/\bpayment_id\b/)
    const migration = fs.readFileSync(
      path.join(MIGRATIONS, "2026-12-25-ubid-coupons.sql"),
      "utf8"
    )
    expect(migration).not.toMatch(/^\s*order_id\s/m)
    expect(migration).not.toMatch(/^\s*payment_id\s/m)
  })
})
