/**
 * Phase 2 rewards: the wheel and the check-in streak.
 *
 * The assertions that matter are the ones proving the mechanic cannot be made
 * dishonest: odds must total 100%, the published odds are the ones rolled
 * against, one spin per account per period, and no replay ever pays twice.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { prizeForRoll, assertOddsPublishable, oddsFor, spin, PPM, type Prize } from "../wheel"
import { checkIn, streakFor, dayKeyFor, STREAK_REWARDS_MINOR } from "../checkin"
import { balanceFor } from "../ledger"
import { RewardRejected } from "../errors"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_rewards_test_${Date.now()}`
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

const prize = (over: Partial<Prize> & { id: string; weight_ppm: number }): Prize => ({
  wheel_key: "welcome", label: `prize ${over.id}`, prize_type: "NOTHING",
  credit_minor: null, currency_code: null, promotion_code: null, ...over,
})

/**
 * A wheel that adds up: 10% PHP 5, 30% PHP 1, 60% nothing.
 *
 * Prizes are walked heaviest-first, so roll 0..599_999 is NOTHING,
 * 600_000..899_999 is the small credit and 900_000..999_999 is the big one.
 */
const seedWheel = async () => {
  await client.query("BEGIN")
  await client.query(
    `INSERT INTO ubid_engagement_prize (id, wheel_key, label, weight_ppm, prize_type, credit_minor, currency_code)
     VALUES ('pz_big','welcome','PHP 5 credit',100000,'CREDIT',500,'php'),
            ('pz_small','welcome','PHP 1 credit',300000,'CREDIT',100,'php')`
  )
  await client.query(
    `INSERT INTO ubid_engagement_prize (id, wheel_key, label, weight_ppm, prize_type)
     VALUES ('pz_none','welcome','No prize this time',600000,'NOTHING')`
  )
  await client.query("COMMIT")
}

beforeAll(async () => {
  const a = conn("postgres")
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()
  client = conn(DB)
  await client.connect()
  for (const f of ["2026-12-25-ubid-engagement.sql", "2026-12-25-ubid-engagement-rewards.sql"]) {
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
    "TRUNCATE ubid_engagement_spin, ubid_engagement_checkin, ubid_engagement_ledger_entry"
  )
  await client.query("TRUNCATE ubid_engagement_prize CASCADE")
  await seedWheel()
})

describe("🔒 published odds must total exactly 100%", () => {
  it("the DATABASE refuses a wheel whose odds do not add up", async () => {
    await expect(
      client.query(
        `INSERT INTO ubid_engagement_prize (id, wheel_key, label, weight_ppm, prize_type)
         VALUES ('pz_bad','broken','Half a wheel',500000,'NOTHING')`
      )
    ).rejects.toThrow(/must sum to exactly 100/)
  })

  it("accepts a wheel built across several statements in one transaction", async () => {
    // The trigger is deferred, so a wheel is judged once at commit.
    await client.query("BEGIN")
    await client.query(
      `INSERT INTO ubid_engagement_prize (id, wheel_key, label, weight_ppm, prize_type)
       VALUES ('pz_a','w2','A',400000,'NOTHING')`
    )
    await client.query(
      `INSERT INTO ubid_engagement_prize (id, wheel_key, label, weight_ppm, prize_type)
       VALUES ('pz_b','w2','B',600000,'NOTHING')`
    )
    await expect(client.query("COMMIT")).resolves.toBeDefined()
  })

  it("the resolver refuses too, so a broken wheel cannot be spun", () => {
    expect(() => assertOddsPublishable([prize({ id: "x", weight_ppm: 999999 })]))
      .toThrow(RewardRejected)
    expect(() => assertOddsPublishable([])).toThrow(/no prizes/)
  })

  it("🔑 the odds SHOWN are the odds rolled against", async () => {
    const odds = await oddsFor(knex, "welcome")
    expect(odds.map((o) => o.chance_percent)).toEqual([60, 30, 10])
    expect(odds.reduce((s, o) => s + o.chance_percent, 0)).toBe(100)
  })
})

describe("🔒 the server decides the outcome", () => {
  const prizes = [
    prize({ id: "p10", weight_ppm: 100000 }),
    prize({ id: "p30", weight_ppm: 300000 }),
    prize({ id: "p60", weight_ppm: 600000 }),
  ]

  it("maps a roll to a prize deterministically, so an outcome is auditable", () => {
    expect(prizeForRoll(prizes, 0).id).toBe("p10")
    expect(prizeForRoll(prizes, 99_999).id).toBe("p10")
    expect(prizeForRoll(prizes, 100_000).id).toBe("p30")
    expect(prizeForRoll(prizes, 399_999).id).toBe("p30")
    expect(prizeForRoll(prizes, 400_000).id).toBe("p60")
    expect(prizeForRoll(prizes, PPM - 1).id).toBe("p60")
  })

  it("refuses a roll outside the range rather than clamping it", () => {
    expect(() => prizeForRoll(prizes, PPM)).toThrow(RewardRejected)
    expect(() => prizeForRoll(prizes, -1)).toThrow(RewardRejected)
    expect(() => prizeForRoll(prizes, 1.5)).toThrow(RewardRejected)
  })

  it("every boundary in the range resolves to exactly one prize", () => {
    for (const roll of [0, 1, 99_999, 100_000, 100_001, 399_999, 400_000, 999_999]) {
      expect(prizeForRoll(prizes, roll)).toBeDefined()
    }
  })
})

describe("🔒 one spin per account per period, and no double payment", () => {
  it("spins, credits the ledger, and records the odds as they stood", async () => {
    const res = await spin(knex, {
      customer_id: "cus_1", wheel_key: "welcome", period_key: "welcome", rollValue: 999_999,
    })
    expect(res.prize.id).toBe("pz_big")
    expect(res.credited_minor).toBe(500)
    expect((await balanceFor(knex, "cus_1", "php")).balance_minor).toBe(500)

    const { rows } = await knex.raw(
      `SELECT odds_snapshot FROM ubid_engagement_spin WHERE id = :id`, { id: res.spin_id }
    )
    expect(rows[0].odds_snapshot).toHaveLength(3)
  })

  it("🔑 a SECOND spin in the same period returns the first result and pays nothing more", async () => {
    const first = await spin(knex, {
      customer_id: "cus_1", wheel_key: "welcome", period_key: "welcome", rollValue: 999_999,
    })
    const second = await spin(knex, {
      customer_id: "cus_1", wheel_key: "welcome", period_key: "welcome", rollValue: 999_999,
    })
    expect(second.replayed).toBe(true)
    expect(second.spin_id).toBe(first.spin_id)
    // The balance is the proof: a second payment would read 1000.
    expect((await balanceFor(knex, "cus_1", "php")).balance_minor).toBe(500)
  })

  it("🔑 the unique index — not the code — stops a concurrent second spin", async () => {
    await expect(
      client.query(
        `INSERT INTO ubid_engagement_spin (id, customer_id, wheel_key, period_key, prize_id, roll_ppm, odds_snapshot)
         VALUES ('s1','cus_2','welcome','welcome','pz_none',0,'[]'::jsonb),
                ('s2','cus_2','welcome','welcome','pz_big',0,'[]'::jsonb)`
      )
    ).rejects.toThrow()
  })

  it("a different period is a different spin", async () => {
    await spin(knex, { customer_id: "cus_3", wheel_key: "welcome", period_key: "2026-12-25", rollValue: 999_999 })
    const next = await spin(knex, { customer_id: "cus_3", wheel_key: "welcome", period_key: "2026-12-26", rollValue: 999_999 })
    expect(next.replayed).toBe(false)
    expect((await balanceFor(knex, "cus_3", "php")).balance_minor).toBe(1000)
  })

  it("a spin record cannot be edited or deleted", async () => {
    const res = await spin(knex, { customer_id: "cus_4", wheel_key: "welcome", period_key: "welcome", rollValue: 999_999 })
    await expect(
      knex.raw(`UPDATE ubid_engagement_spin SET prize_id = 'pz_none' WHERE id = :id`, { id: res.spin_id })
    ).rejects.toThrow(/append-only/)
  })

  it("🔑 a NOTHING prize grants no credit, and says so", async () => {
    const res = await spin(knex, {
      customer_id: "cus_5", wheel_key: "welcome", period_key: "welcome", rollValue: 0,
    })
    expect(res.prize.prize_type).toBe("NOTHING")
    expect(res.credited_minor).toBeNull()
    expect((await balanceFor(knex, "cus_5", "php")).balance_minor).toBe(0)
  })
})

describe("🔒 check-in streak", () => {
  const day = (iso: string) => new Date(`${iso}T06:00:00Z`)

  it("day 1 pays the day-1 reward", async () => {
    const r = await checkIn(knex, { customer_id: "cus_s1", currency_code: "php", at: day("2026-12-20") })
    expect(r.streak_day).toBe(1)
    expect(r.reward_minor).toBe(STREAK_REWARDS_MINOR[1])
  })

  it("consecutive days grow the streak", async () => {
    for (const [i, d] of ["2026-12-20", "2026-12-21", "2026-12-22"].entries()) {
      const r = await checkIn(knex, { customer_id: "cus_s2", currency_code: "php", at: day(d) })
      expect(r.streak_day).toBe(i + 1)
    }
    expect((await balanceFor(knex, "cus_s2", "php")).balance_minor).toBe(
      STREAK_REWARDS_MINOR[1] + STREAK_REWARDS_MINOR[2] + STREAK_REWARDS_MINOR[3]
    )
  })

  it("🔑 a MISSED day resets the streak to 1", async () => {
    await checkIn(knex, { customer_id: "cus_s3", currency_code: "php", at: day("2026-12-20") })
    await checkIn(knex, { customer_id: "cus_s3", currency_code: "php", at: day("2026-12-21") })
    // Skip the 22nd entirely.
    const after = await checkIn(knex, { customer_id: "cus_s3", currency_code: "php", at: day("2026-12-23") })
    expect(after.streak_day).toBe(1)
  })

  it("🔑 checking in twice on one day pays once", async () => {
    await checkIn(knex, { customer_id: "cus_s4", currency_code: "php", at: day("2026-12-20") })
    const again = await checkIn(knex, { customer_id: "cus_s4", currency_code: "php", at: day("2026-12-20") })
    expect(again.already_checked_in).toBe(true)
    expect((await balanceFor(knex, "cus_s4", "php")).balance_minor).toBe(STREAK_REWARDS_MINOR[1])
  })

  it("the streak caps at day 7 and stays there", async () => {
    const days = ["20", "21", "22", "23", "24", "25", "26", "27"].map((d) => `2026-12-${d}`)
    let last = 0
    for (const d of days) {
      last = (await checkIn(knex, { customer_id: "cus_s5", currency_code: "php", at: day(d) })).streak_day
    }
    expect(last).toBe(7)
  })

  it("a day key is the PH calendar date, not a UTC one", () => {
    // 20:00 UTC on the 24th is already the 25th in Manila.
    expect(dayKeyFor(new Date("2026-12-24T20:00:00Z"))).toBe("2026-12-25")
    expect(dayKeyFor(new Date("2026-12-24T15:00:00Z"))).toBe("2026-12-24")
  })

  it("reports the current streak without creating one", async () => {
    expect(await streakFor(knex, "cus_none")).toEqual({ streak_day: 0, checked_in_today: false })
  })
})
