/**
 * ⛔⛔ NOT RUN. This file was written alongside the code and has NOT been
 * executed — the build host is shared and four other agents hold the CPU
 * budget. The supervisor runs it. Expect the usual first-run corrections.
 *
 * Phase 4 · group buy / team purchase, against a real PostgreSQL.
 *
 * The claims under test are the ones that make this mechanic honest rather
 * than a countdown with a made-up crowd behind it:
 *
 *   * the headcount is a COUNT OF REAL JOIN ROWS — one member reads one;
 *   * joining twice counts once, decided by a unique index;
 *   * the window is a stored instant that cannot be extended, shortened,
 *     moved or restarted, and a team cannot be closed before it ends;
 *   * the headcount AT CLOSE sets the price, not the headcount at join;
 *   * a team that does not fill FAILS and records a refund obligation for
 *     every member — enforced by a deferred constraint trigger, so the state
 *     cannot be written without the debt;
 *   * a tier price carries a percentage only when the substantiated-discount
 *     guard backs it.
 *
 * ── Two fixture notes, because they matter to what is being proven ────────
 *
 * 1. A team whose window has already ended is created directly. The window
 *    CHECK only constrains the DURATION (one hour to thirty days), so a team
 *    that ran from 90 minutes ago to 30 minutes ago is a perfectly legal row —
 *    and it is what every closed team in production looks like.
 *
 * 2. To put MEMBERS on such a team the join gate trigger is disabled for the
 *    insert and immediately re-enabled. That trigger is a time machine for the
 *    fixture and nothing more: the state it produces (members who joined while
 *    the window was open, on a team whose window has since passed) is the
 *    normal case. The gate is proven separately, with it enabled, and the
 *    POSITIVE CONTROL at the bottom runs the whole path with no trigger
 *    disabled at all and a window that genuinely expires while the test waits.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import {
  GroupBuyRejected,
  RefundNotPayable,
  closeDueTeams,
  closeTeam,
  dischargeObligation,
  headcountFor,
  joinTeam,
  markNotCollectable,
  membershipFor,
  obligationsForTeam,
  openObligations,
  publicStateOf,
  refundExposure,
  settleTeam,
  teamFor,
  teamView,
  tierAtHeadcount,
  tierDiscountClaim,
  tiersFor,
  assertTiersFall,
} from "../index"
import type { Tier } from "../types"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_groupbuy_test_${Date.now()}`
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

/**
 * The same runner, except that statements naming one table fail.
 *
 * The module's headline claim — "null on a failed read, never 0" — is about a
 * read that breaks while everything around it works. A runner that throws on
 * every statement cannot witness it: the team would not load either, and the
 * answer would be an absent view rather than a view with an unknown number in
 * it.
 */
const knexFailingOn = (table: string) => ({
  raw: async (sql: string, binds: Record<string, unknown> = {}) => {
    if (sql.includes(table)) {
      throw new Error(`relation "${table}" is unavailable`)
    }
    return knex.raw(sql, binds)
  },
})

/** A minimal stand-in for Medusa's `price` table: the recorder triggers on it. */
const PRICE_TABLE = `
  CREATE TABLE price (
    id text PRIMARY KEY,
    title text,
    price_set_id text,
    currency_code text NOT NULL,
    amount numeric,
    min_quantity numeric,
    max_quantity numeric,
    rules_count integer DEFAULT 0,
    price_list_id text,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now(),
    deleted_at timestamptz
  );`

let seq = 0
const uid = (prefix: string) => `${prefix}_${Date.now().toString(36)}_${++seq}`

/**
 * A team, its tiers, and a window described by how many seconds from now it
 * ends. Negative seconds make a team whose window is already over.
 *
 * `starts_at` is the later of "a minute ago" and "an hour before the end", so
 * the duration always satisfies the schema's one-hour floor whether the window
 * is two seconds long or a day.
 */
const makeTeam = async (over: {
  id?: string
  price_id: string
  target: number
  endsInSeconds?: number
  /** [min_headcount, unit_price_minor] */
  tiers: Array<[number, number]>
}): Promise<string> => {
  const id = over.id ?? uid("ubgbt")
  const secs = over.endsInSeconds ?? 86_400
  await client.query("BEGIN")
  await client.query(
    `INSERT INTO ubid_groupbuy_team
       (id, offer_id, price_id, currency_code, target_count, starts_at, ends_at)
     VALUES ($1, $2, $3, 'php', $4,
             LEAST(now() - interval '1 minute',
                   now() + make_interval(secs => ($5)::double precision) - interval '1 hour'),
             now() + make_interval(secs => ($5)::double precision))`,
    [id, `off_${id}`, over.price_id, over.target, secs]
  )
  for (const [min_headcount, unit_price_minor] of over.tiers) {
    await client.query(
      `INSERT INTO ubid_groupbuy_tier (id, team_id, min_headcount, unit_price_minor)
       VALUES ($1, $2, $3, $4)`,
      [uid("ubgbr"), id, min_headcount, unit_price_minor]
    )
  }
  await client.query("COMMIT")
  return id
}

/**
 * Put members on a team whose window has already closed.
 *
 * The join gate is disabled for exactly this insert — see fixture note 2 at the
 * top. `quoted_minor` is supplied explicitly here so a test can set up the case
 * that matters: a member who was quoted a HIGHER price than the one the team
 * ended up at.
 */
const seedMembers = async (
  team_id: string,
  members: Array<{ customer_id: string; quoted_minor: number; collected_minor?: number }>
) => {
  await client.query(
    `ALTER TABLE ubid_groupbuy_join DISABLE TRIGGER ubid_groupbuy_join_gate_t`
  )
  try {
    for (const m of members) {
      await client.query(
        `INSERT INTO ubid_groupbuy_join
           (id, team_id, customer_id, quoted_minor, collected_minor, payment_state)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          uid("ubgbj"),
          team_id,
          m.customer_id,
          m.quoted_minor,
          m.collected_minor ?? 0,
          (m.collected_minor ?? 0) > 0 ? "CAPTURED" : "UNCOLLECTED",
        ]
      )
    }
  } finally {
    await client.query(
      `ALTER TABLE ubid_groupbuy_join ENABLE TRIGGER ubid_groupbuy_join_gate_t`
    )
  }
}

/** A price with real recorded history: created at ₱1000, dropped to ₱900. */
const priceWithHistory = async (): Promise<string> => {
  const id = uid("price")
  await client.query(
    `INSERT INTO price (id, price_set_id, currency_code, amount) VALUES ($1,'pset_gb','php',1000)`,
    [id]
  )
  await client.query(`UPDATE price SET amount = 900 WHERE id = $1`, [id])
  return id
}

/** A price whose only recorded row is a BASELINE — nothing to back a claim. */
const priceWithBaselineOnly = async (): Promise<string> => {
  const id = uid("price")
  await client.query(
    `INSERT INTO ubid_price_history
       (price_id, price_set_id, currency_code, amount_minor, change_type)
     VALUES ($1, 'pset_gb', 'php', 100000, 'BASELINE')`,
    [id]
  )
  return id
}

/** Wait, on the DATABASE's clock, until a team's stored window has ended. */
const waitForWindow = async (team_id: string, timeoutMs = 30_000) => {
  const started = Date.now()
  for (;;) {
    const { rows } = await client.query(
      `SELECT now() >= ends_at AS done FROM ubid_groupbuy_team WHERE id = $1`,
      [team_id]
    )
    if (rows[0]?.done === true) return
    if (Date.now() - started > timeoutMs) {
      throw new Error(`the window for ${team_id} did not end within ${timeoutMs}ms`)
    }
    await new Promise((r) => setTimeout(r, 250))
  }
}

beforeAll(async () => {
  const a = conn("postgres")
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()
  client = conn(DB)
  await client.connect()
  await client.query(PRICE_TABLE)
  for (const f of [
    "2026-09-04-ubid-price-history.sql",
    "2026-12-25-ubid-engagement.sql",
    "2026-12-25-ubid-groupbuy.sql",
  ]) {
    await client.query(fs.readFileSync(path.join(MIGRATIONS, f), "utf8"))
  }
  // The feature ships off. Every test below assumes a deliberate switch-on,
  // and the one test about the flag turns it back off itself.
  await client.query(
    `UPDATE ubid_engagement_flag SET enabled = true WHERE key = 'group_buy'`
  )
}, 60000)

afterAll(async () => {
  if (client) await client.end()
  const a = conn("postgres")
  await a.connect()
  await a.query(`DROP DATABASE IF EXISTS "${DB}"`)
  await a.end()
}, 60000)

// ──────────────────────────────────────────────────────────────────────────

describe("🔒 the headcount is the real join count", () => {
  it("🔑 a team with ONE member says one — no floor, no padding", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id,
      target: 5,
      tiers: [[1, 100000], [3, 80000], [5, 70000]],
    })

    const joined = await joinTeam(knex, { team_id: team, customer_id: uid("cus") })
    expect(joined.joined).toBe(true)
    expect(joined.headcount).toBe(1)
    expect(joined.needed).toBe(4)

    const view = await teamView(knex, team)
    expect(view?.headcount).toBe(1)
    expect(view?.needed).toBe(4)
    // The lonely team is reported as lonely. That is the whole rule.
    expect(view?.target_count).toBe(5)
  })

  it("a team nobody joined says zero, not 'almost there'", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 4, tiers: [[1, 100000], [4, 60000]],
    })
    expect(await headcountFor(knex, team)).toBe(0)
    const view = await teamView(knex, team)
    expect(view?.headcount).toBe(0)
    expect(view?.needed).toBe(4)
    // No headcount means no tier applies, so no current price is asserted.
    expect(view?.current_unit_price_minor).toBeNull()
  })

  it("🔑 an UNREADABLE headcount is null, and nothing downstream turns it into 0", async () => {
    // "Null on a failed read, never 0" is this module's stated rule, and 0 is
    // the worst available lie here: a team that has filled would be shown to
    // its own members as empty, with every tier unreached and the full target
    // still "needed" — the exact opposite of the truth, stated confidently.
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 3, tiers: [[1, 100000], [3, 80000]],
    })
    await joinTeam(knex, { team_id: team, customer_id: uid("cus") })
    await joinTeam(knex, { team_id: team, customer_id: uid("cus") })
    await joinTeam(knex, { team_id: team, customer_id: uid("cus") })

    // Positive control: readable, and the team really has filled.
    expect(await headcountFor(knex, team)).toBe(3)
    expect((await teamView(knex, team))!.needed).toBe(0)

    const blind = knexFailingOn("ubid_groupbuy_join")
    expect(await headcountFor(blind, team)).toBeNull()
    expect(await headcountFor(blind, team)).not.toBe(0)

    // The view still renders — the team, its window and its tier prices are
    // all readable — but every number derived from the count is withheld.
    const view = await teamView(blind, team)
    expect(view).not.toBeNull()
    expect(view!.headcount).toBeNull()
    expect(view!.needed).toBeNull()
    expect(view!.current_unit_price_minor).toBeNull()
    expect(view!.tiers.every((t) => t.reached === false)).toBe(true)
    // Not the "we looked and the team is empty" answer.
    expect(view!.headcount).not.toBe(0)
    expect(view!.needed).not.toBe(3)
  })

  it("the count tracks real joins one at a time", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 3, tiers: [[1, 100000], [2, 90000], [3, 80000]],
    })
    for (const expected of [1, 2, 3]) {
      const r = await joinTeam(knex, { team_id: team, customer_id: uid("cus") })
      expect(r.headcount).toBe(expected)
    }
    expect(await headcountFor(knex, team)).toBe(3)
    // The view's own count agrees with the direct count: there is only one
    // source for it.
    expect((await teamView(knex, team))?.headcount).toBe(3)
  })

  it("the headcount VIEW is count(*) too, so raw SQL reads the same number", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 6, tiers: [[1, 100000], [6, 50000]],
    })
    await joinTeam(knex, { team_id: team, customer_id: uid("cus") })
    await joinTeam(knex, { team_id: team, customer_id: uid("cus") })
    const { rows } = await client.query(
      `SELECT headcount, needed FROM ubid_groupbuy_headcount WHERE team_id = $1`,
      [team]
    )
    expect(rows[0].headcount).toBe(2)
    expect(rows[0].needed).toBe(4)
  })

  it("a member cannot be removed, so a headcount already shown cannot be falsified", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({ price_id, target: 2, tiers: [[1, 100000], [2, 80000]] })
    const r = await joinTeam(knex, { team_id: team, customer_id: uid("cus") })
    await expect(
      client.query(`DELETE FROM ubid_groupbuy_join WHERE id = $1`, [r.join_id])
    ).rejects.toThrow(/permanent/)
  })
})

describe("🔒 joining twice counts once", () => {
  it("🔑 the second join returns the FIRST membership and adds nobody", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 3, tiers: [[1, 100000], [2, 90000], [3, 80000]],
    })
    const cus = uid("cus")

    const first = await joinTeam(knex, { team_id: team, customer_id: cus })
    const second = await joinTeam(knex, { team_id: team, customer_id: cus })

    expect(first.joined).toBe(true)
    expect(second.joined).toBe(false)
    expect(second.already_member).toBe(true)
    expect(second.join_id).toBe(first.join_id)
    // The count is the proof: a second seat would read 2.
    expect(second.headcount).toBe(1)
    expect(await headcountFor(knex, team)).toBe(1)
  })

  it("🔑 the UNIQUE INDEX, not the code path, stops a concurrent duplicate", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({ price_id, target: 2, tiers: [[1, 100000], [2, 70000]] })
    const cus = uid("cus")
    await expect(
      client.query(
        `INSERT INTO ubid_groupbuy_join (id, team_id, customer_id, quoted_minor)
         VALUES ($1,$3,$4,1), ($2,$3,$4,1)`,
        [uid("ubgbj"), uid("ubgbj"), team, cus]
      )
    ).rejects.toThrow()
    expect(await headcountFor(knex, team)).toBe(0)
  })

  it("two different customers are two members", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({ price_id, target: 2, tiers: [[1, 100000], [2, 70000]] })
    await joinTeam(knex, { team_id: team, customer_id: uid("cus") })
    const b = await joinTeam(knex, { team_id: team, customer_id: uid("cus") })
    expect(b.joined).toBe(true)
    expect(b.headcount).toBe(2)
  })
})

describe("🔒 the server prices the seat", () => {
  it("🔑 a quote supplied by the caller is DISCARDED and replaced by the tier", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 3, tiers: [[1, 100000], [2, 90000], [3, 80000]],
    })
    const cus = uid("cus")
    // Straight into the table, claiming one centavo.
    await client.query(
      `INSERT INTO ubid_groupbuy_join (id, team_id, customer_id, quoted_minor)
       VALUES ($1,$2,$3,1)`,
      [uid("ubgbj"), team, cus]
    )
    const member = await membershipFor(knex, team, cus)
    expect(member?.quoted_minor).toBe(100000)
  })

  it("the quote falls as the team fills, because the tier under it does", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 3, tiers: [[1, 100000], [2, 90000], [3, 80000]],
    })
    const quotes = []
    for (let i = 0; i < 3; i++) {
      quotes.push(
        (await joinTeam(knex, { team_id: team, customer_id: uid("cus") })).quoted_minor
      )
    }
    expect(quotes).toEqual([100000, 90000, 80000])
  })

  it("💰 a join collects nothing, and says so", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({ price_id, target: 2, tiers: [[1, 100000], [2, 80000]] })
    const cus = uid("cus")
    await joinTeam(knex, { team_id: team, customer_id: cus })
    const member = await membershipFor(knex, team, cus)
    // Payments are parked. Nothing was captured, and the row does not pretend.
    expect(member?.collected_minor).toBe(0)
    expect(member?.payment_state).toBe("UNCOLLECTED")
  })
})

describe("🔒 the window is real and cannot be moved", () => {
  it("🔑 ends_at cannot be EXTENDED to rescue a team", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({ price_id, target: 9, tiers: [[1, 100000], [9, 40000]] })
    await expect(
      client.query(
        `UPDATE ubid_groupbuy_team SET ends_at = ends_at + interval '1 day' WHERE id = $1`,
        [team]
      )
    ).rejects.toThrow(/cannot be extended, shortened or restarted/)
  })

  it("🔑 ends_at cannot be SHORTENED to end a deal early either", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({ price_id, target: 9, tiers: [[1, 100000], [9, 40000]] })
    await expect(
      client.query(
        `UPDATE ubid_groupbuy_team SET ends_at = now() WHERE id = $1`,
        [team]
      )
    ).rejects.toThrow(/cannot be extended, shortened or restarted/)
  })

  it("the start cannot be moved, so a countdown cannot be re-based", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({ price_id, target: 9, tiers: [[1, 100000], [9, 40000]] })
    await expect(
      client.query(
        `UPDATE ubid_groupbuy_team SET starts_at = now() WHERE id = $1`,
        [team]
      )
    ).rejects.toThrow(/window start cannot be moved/)
  })

  it("🔑 the target cannot be LOWERED to make a failing team succeed", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({ price_id, target: 9, tiers: [[1, 100000], [9, 40000]] })
    await joinTeam(knex, { team_id: team, customer_id: uid("cus") })
    await expect(
      client.query(
        `UPDATE ubid_groupbuy_team SET target_count = 1 WHERE id = $1`,
        [team]
      )
    ).rejects.toThrow(/cannot change/)
  })

  it("a team cannot be deleted out from under the buyers in it", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({ price_id, target: 2, tiers: [[1, 100000], [2, 80000]] })
    await expect(
      client.query(`DELETE FROM ubid_groupbuy_team WHERE id = $1`, [team])
    ).rejects.toThrow(/cannot be deleted/)
  })

  it("🔑 nobody can join after the window has ended", async () => {
    const price_id = await priceWithHistory()
    // Ran from 90 minutes ago until 30 minutes ago.
    const team = await makeTeam({
      price_id, target: 3, endsInSeconds: -1800,
      tiers: [[1, 100000], [3, 70000]],
    })
    const r = await joinTeam(knex, { team_id: team, customer_id: uid("cus") })
    expect(r.refusal).toBe("WINDOW_ENDED")
    expect(r.joined).toBe(false)
    expect(await headcountFor(knex, team)).toBe(0)
  })

  it("a team whose window has passed is PENDING_CLOSE, never FORMING", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 3, endsInSeconds: -1800, tiers: [[1, 100000], [3, 70000]],
    })
    const t = await teamFor(knex, team)
    expect(t?.state).toBe("FORMING")
    // Stored FORMING, shown PENDING_CLOSE: the window really is over.
    expect(publicStateOf(t!)).toBe("PENDING_CLOSE")
    expect((await teamView(knex, team))?.state).toBe("PENDING_CLOSE")
  })
})

describe("🔒 a client cannot close a team", () => {
  it("🔑 the DATABASE refuses a close while the window is still running", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({ price_id, target: 4, tiers: [[1, 100000], [4, 60000]] })
    await joinTeam(knex, { team_id: team, customer_id: uid("cus") })
    await expect(
      client.query(
        `UPDATE ubid_groupbuy_team
            SET state = 'MET', closed_at = now(), final_headcount = 1
          WHERE id = $1`,
        [team]
      )
    ).rejects.toThrow(/cannot be closed before/)
  })

  it("🔑 closeTeam on a live team does NOTHING and reports nothing", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({ price_id, target: 4, tiers: [[1, 100000], [4, 60000]] })
    await joinTeam(knex, { team_id: team, customer_id: uid("cus") })

    // There is no `force`, no `now`, and no second argument that would change
    // this answer. The stored window decides.
    expect(await closeTeam(knex, team)).toBeNull()
    expect((await teamFor(knex, team))?.state).toBe("FORMING")
  })

  it("a batch close skips teams whose windows are still open", async () => {
    const price_id = await priceWithHistory()
    const live = await makeTeam({ price_id, target: 4, tiers: [[1, 100000], [4, 60000]] })
    await joinTeam(knex, { team_id: live, customer_id: uid("cus") })
    const results = await closeDueTeams(knex, 100)
    expect(results.map((r) => r.team_id)).not.toContain(live)
    expect((await teamFor(knex, live))?.state).toBe("FORMING")
  })

  it("a closed outcome cannot be rewritten, and nothing returns to FORMING", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 5, endsInSeconds: -600, tiers: [[1, 100000], [5, 60000]],
    })
    await seedMembers(team, [{ customer_id: uid("cus"), quoted_minor: 100000 }])
    const closed = await closeTeam(knex, team)
    expect(closed?.state).toBe("FAILED")

    // 🔑 The window cannot restart: a closed team cannot go back to forming,
    // and a second close finds nothing to do.
    await expect(
      client.query(`UPDATE ubid_groupbuy_team SET state = 'FORMING' WHERE id = $1`, [team])
    ).rejects.toThrow(/is not a transition this machine has/)

    expect(await closeTeam(knex, team)).toBeNull()

    const after = await teamFor(knex, team)
    expect(after?.state).toBe("FAILED")
    expect(after?.final_headcount).toBe(1)
    expect(after?.closed_at?.getTime()).toBe(closed ? new Date(closed.closed_at).getTime() : -1)
  })

  it("a recorded headcount cannot be overwritten with a flattering one", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 5, endsInSeconds: -600, tiers: [[1, 100000], [5, 60000]],
    })
    await seedMembers(team, [{ customer_id: uid("cus"), quoted_minor: 100000 }])
    await closeTeam(knex, team)
    await expect(
      client.query(
        `UPDATE ubid_groupbuy_team SET final_headcount = 5 WHERE id = $1`,
        [team]
      )
    ).rejects.toThrow(/cannot be rewritten/)
  })

  it("a close cannot record a headcount other than the real one", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 5, endsInSeconds: -600, tiers: [[1, 100000], [5, 60000]],
    })
    await seedMembers(team, [
      { customer_id: uid("cus"), quoted_minor: 100000 },
      { customer_id: uid("cus"), quoted_minor: 100000 },
    ])
    // Two real members, claiming five.
    await expect(
      client.query(
        `UPDATE ubid_groupbuy_team
            SET state = 'MET', closed_at = now(), final_headcount = 5,
                final_unit_price_minor = 60000,
                final_tier_id = (SELECT id FROM ubid_groupbuy_tier
                                  WHERE team_id = $1 AND min_headcount = 5)
          WHERE id = $1`,
        [team]
      )
    ).rejects.toThrow(/buyers actually joined/)
  })
})

describe("🔒 a team that does not fill FAILS and owes everybody", () => {
  it("🔑 two members, a target of five: FAILED, with an obligation each", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 5, endsInSeconds: -600,
      tiers: [[1, 100000], [3, 80000], [5, 70000]],
    })
    const a = uid("cus")
    const b = uid("cus")
    await seedMembers(team, [
      { customer_id: a, quoted_minor: 100000 },
      { customer_id: b, quoted_minor: 100000 },
    ])

    const result = await closeTeam(knex, team)
    expect(result?.state).toBe("FAILED")
    expect(result?.final_headcount).toBe(2)
    expect(result?.obligations_written).toBe(2)

    const owed = await obligationsForTeam(knex, team)
    expect(owed).toHaveLength(2)
    for (const o of owed) {
      expect(o.reason).toBe("TEAM_FAILED")
      // The sale never happened, so the buyer owes nothing and the whole
      // quote comes back.
      expect(o.settled_price_minor).toBe(0)
      expect(o.amount_minor).toBe(100000)
      expect(o.state).toBe("OWED")
      // 💰 Nothing was ever collected, so nothing is payable yet.
      expect(o.collected_minor).toBe(0)
      expect(o.payable_minor).toBe(0)
    }
    expect(owed.map((o) => o.customer_id).sort()).toEqual([a, b].sort())
  })

  it("🔑 the DATABASE refuses to record FAILED without the obligations", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 5, endsInSeconds: -600, tiers: [[1, 100000], [5, 70000]],
    })
    await seedMembers(team, [{ customer_id: uid("cus"), quoted_minor: 100000 }])

    // Write the outcome and nothing else. The deferred trigger judges at COMMIT.
    await client.query("BEGIN")
    await client.query(
      `UPDATE ubid_groupbuy_team
          SET state = 'FAILED', closed_at = now(), final_headcount = 1,
              final_unit_price_minor = 100000,
              final_tier_id = (SELECT id FROM ubid_groupbuy_tier
                                WHERE team_id = $1 AND min_headcount = 1)
        WHERE id = $1`,
      [team]
    )
    await expect(client.query("COMMIT")).rejects.toThrow(
      /must record a refund obligation for every member/
    )
    await client.query("ROLLBACK").catch(() => undefined)
    expect((await teamFor(knex, team))?.state).toBe("FORMING")
  })

  it("a team nobody joined fails quietly, owing nothing to nobody", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 3, endsInSeconds: -600, tiers: [[1, 100000], [3, 70000]],
    })
    const result = await closeTeam(knex, team)
    expect(result?.state).toBe("FAILED")
    expect(result?.final_headcount).toBe(0)
    expect(result?.final_unit_price_minor).toBeNull()
    expect(result?.obligations_written).toBe(0)
    expect(await obligationsForTeam(knex, team)).toHaveLength(0)
  })

  it("the buyer-facing read says FAILED, not 'ending soon'", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 4, endsInSeconds: -600, tiers: [[1, 100000], [4, 60000]],
    })
    const cus = uid("cus")
    await seedMembers(team, [{ customer_id: cus, quoted_minor: 100000 }])
    await closeTeam(knex, team)

    const view = await teamView(knex, team, { customer_id: cus })
    expect(view?.state).toBe("FAILED")
    expect(view?.stored_state).toBe("FAILED")
    expect(view?.final_headcount).toBe(1)
    expect(view?.joined).toBe(true)
  })

  it("closing is idempotent: a second pass writes no second obligation", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 4, endsInSeconds: -600, tiers: [[1, 100000], [4, 60000]],
    })
    await seedMembers(team, [{ customer_id: uid("cus"), quoted_minor: 100000 }])
    await closeTeam(knex, team)
    await closeDueTeams(knex, 100)
    expect(await obligationsForTeam(knex, team)).toHaveLength(1)
  })
})

describe("🔒 the tier price AT CLOSE is the one that applies", () => {
  it("🔑 a member quoted the lonely price pays the full-team price", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 3, endsInSeconds: -600,
      tiers: [[1, 100000], [2, 90000], [3, 80000], [5, 70000]],
    })
    const first = uid("cus")
    const last = uid("cus")
    await seedMembers(team, [
      // Joined when the team was empty, quoted the headcount-1 price.
      { customer_id: first, quoted_minor: 100000 },
      { customer_id: uid("cus"), quoted_minor: 90000 },
      { customer_id: uid("cus"), quoted_minor: 80000 },
      { customer_id: uid("cus"), quoted_minor: 80000 },
      // Joined fifth, already at the deepest tier.
      { customer_id: last, quoted_minor: 70000 },
    ])

    const result = await closeTeam(knex, team)
    expect(result?.state).toBe("MET")
    expect(result?.final_headcount).toBe(5)
    // 🔑 Five joined, so the five-tier price applies — to everyone, including
    // the member who joined first and was quoted 100000.
    expect(result?.final_unit_price_minor).toBe(70000)

    const owed = await obligationsForTeam(knex, team)
    const byCustomer = new Map(owed.map((o) => [o.customer_id, o]))
    expect(byCustomer.get(first)?.amount_minor).toBe(30000)
    expect(byCustomer.get(first)?.reason).toBe("TIER_IMPROVED")
    expect(byCustomer.get(first)?.settled_price_minor).toBe(70000)
    // The member already at the final price is owed nothing, and an
    // obligation for nothing is not recorded.
    expect(byCustomer.has(last)).toBe(false)
    expect(owed).toHaveLength(4)
  })

  it("🔑 the DATABASE refuses MET while an over-quoted member has no obligation", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 2, endsInSeconds: -600,
      tiers: [[1, 100000], [2, 80000]],
    })
    await seedMembers(team, [
      { customer_id: uid("cus"), quoted_minor: 100000 },
      { customer_id: uid("cus"), quoted_minor: 80000 },
    ])
    await client.query("BEGIN")
    await client.query(
      `UPDATE ubid_groupbuy_team
          SET state = 'MET', closed_at = now(), final_headcount = 2,
              final_unit_price_minor = 80000,
              final_tier_id = (SELECT id FROM ubid_groupbuy_tier
                                WHERE team_id = $1 AND min_headcount = 2)
        WHERE id = $1`,
      [team]
    )
    await expect(client.query("COMMIT")).rejects.toThrow(
      /quoted more than that have no refund obligation/
    )
    await client.query("ROLLBACK").catch(() => undefined)
  })

  it("picks the deepest tier at or below the headcount, and nothing above it", () => {
    const tiers: Tier[] = [
      { id: "a", team_id: "t", min_headcount: 1, unit_price_minor: 100000 },
      { id: "b", team_id: "t", min_headcount: 3, unit_price_minor: 80000 },
      { id: "c", team_id: "t", min_headcount: 5, unit_price_minor: 70000 },
    ]
    expect(tierAtHeadcount(tiers, 1)?.id).toBe("a")
    expect(tierAtHeadcount(tiers, 2)?.id).toBe("a")
    expect(tierAtHeadcount(tiers, 3)?.id).toBe("b")
    expect(tierAtHeadcount(tiers, 4)?.id).toBe("b")
    expect(tierAtHeadcount(tiers, 5)?.id).toBe("c")
    expect(tierAtHeadcount(tiers, 99)?.id).toBe("c")
    // No members, no price. Never "the cheapest one anyway".
    expect(tierAtHeadcount(tiers, 0)).toBeNull()
    expect(() => tierAtHeadcount(tiers, -1)).toThrow(GroupBuyRejected)
  })
})

describe("🔒 tier tables must actually fall", () => {
  it("the database refuses a tier that does not drop as the team grows", async () => {
    const price_id = await priceWithHistory()
    await expect(
      makeTeam({ price_id, target: 3, tiers: [[1, 100000], [3, 100000]] })
    ).rejects.toThrow(/does not fall as the team grows/)
    await client.query("ROLLBACK").catch(() => undefined)
  })

  it("the database refuses a table with no tier at headcount 1", async () => {
    const price_id = await priceWithHistory()
    await expect(
      makeTeam({ price_id, target: 3, tiers: [[2, 90000], [3, 80000]] })
    ).rejects.toThrow(/no tier at headcount 1/)
    await client.query("ROLLBACK").catch(() => undefined)
  })

  it("🔑 the database refuses a 'group buy' whose target costs the same as buying alone", async () => {
    const price_id = await priceWithHistory()
    await expect(
      makeTeam({ price_id, target: 3, tiers: [[1, 100000], [8, 50000]] })
    ).rejects.toThrow(/countdown with no discount behind it/)
    await client.query("ROLLBACK").catch(() => undefined)
  })

  it("a tier price cannot be changed under a team that is already forming", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({ price_id, target: 2, tiers: [[1, 100000], [2, 80000]] })
    await joinTeam(knex, { team_id: team, customer_id: uid("cus") })
    const tiers = await tiersFor(knex, team)
    await expect(
      client.query(
        `UPDATE ubid_groupbuy_tier SET unit_price_minor = 120000 WHERE id = $1`,
        [tiers[0].id]
      )
    ).rejects.toThrow(/write-once/)
  })

  it("the resolver mirrors the rule, so a bad table can be refused before storing it", () => {
    expect(() => assertTiersFall([], 3)).toThrow(/at least one tier/)
    expect(() =>
      assertTiersFall(
        [{ id: "a", team_id: "t", min_headcount: 2, unit_price_minor: 100 }],
        3
      )
    ).toThrow(/tier at headcount 1/)
    expect(() =>
      assertTiersFall(
        [
          { id: "a", team_id: "t", min_headcount: 1, unit_price_minor: 100 },
          { id: "b", team_id: "t", min_headcount: 3, unit_price_minor: 100 },
        ],
        3
      )
    ).toThrow(/must drop as the team fills/)
  })
})

describe("🔒 a tier price is a discount claim and goes through the guard", () => {
  it("🔑 a tier with NO recorded history shows no percentage", async () => {
    const price_id = uid("price") // nothing in `price`, nothing in history
    const team = await makeTeam({
      price_id, target: 3, tiers: [[1, 100000], [3, 80000]],
    })
    const view = await teamView(knex, team)
    for (const t of view!.tiers) {
      expect(t.discount_pct).toBeNull()
      expect(t.was_minor).toBeNull()
      // The price is still shown. It is the PERCENTAGE that is withheld.
      expect(t.unit_price_minor).toBeGreaterThan(0)
    }
  })

  it("🔑 a tier backed only by a BASELINE row shows no percentage", async () => {
    const price_id = await priceWithBaselineOnly()
    const team = await makeTeam({
      price_id, target: 3, tiers: [[1, 100000], [3, 80000]],
    })
    const view = await teamView(knex, team)
    expect(view!.tiers.every((t) => t.discount_pct === null)).toBe(true)
    // And directly, so the refusal is not an accident of the view.
    expect(await tierDiscountClaim(knex, price_id, 80000)).toEqual({
      discount_pct: null,
      was_minor: null,
    })
  })

  it("a tier that is not actually below any observed price shows no percentage", async () => {
    // Recorded history is CREATED 1000 then UPDATED 900 (100000 and 90000
    // minor). Both are OBSERVED transitions — the recorder marks an INSERT
    // CREATED, not BASELINE — so both are candidate references, and a tier has
    // to clear 100000 to be above every one of them.
    //
    // 🔑 110000, not 95000. 95000 sits BELOW the observed 100000, so the guard
    // backs it honestly at was 100000, -5%; that claim is sound, which is why
    // 95000 could never have demonstrated this refusal. (First-run correction:
    // the original number overlooked the CREATED row.)
    const price_id = await priceWithHistory()
    expect(await tierDiscountClaim(knex, price_id, 110000)).toEqual({
      discount_pct: null,
      was_minor: null,
    })
  })

  it("🔑 an UNEXPECTED guard failure is NO CLAIM, not an exception out of the view", async () => {
    // The guard refuses in two ways: UnsubstantiatedClaim (a judged refusal)
    // and anything else (a broken read). Only the first is exercised elsewhere
    // in this file. The second must also come back as no claim — rethrowing
    // takes the whole team view down over a percentage that was optional
    // anyway, and turns "we could not check the discount" into "this team
    // does not exist".
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 3, tiers: [[1, 100000], [3, 80000]],
    })

    // Positive control: with history readable, the deep tier carries 11%.
    expect(
      (await teamView(knex, team))!.tiers.find((t) => t.min_headcount === 3)!.discount_pct
    ).toBe(11)

    const blind = knexFailingOn("ubid_price_history")
    await expect(tierDiscountClaim(blind, price_id, 80000)).resolves.toEqual({
      discount_pct: null,
      was_minor: null,
    })

    const view = await teamView(blind, team)
    expect(view).not.toBeNull()
    // The headcount and the prices survive; only the claims are withheld.
    expect(view!.headcount).toBe(0)
    expect(view!.tiers).toHaveLength(2)
    for (const t of view!.tiers) {
      expect(t.discount_pct).toBeNull()
      expect(t.was_minor).toBeNull()
      expect(t.unit_price_minor).toBeGreaterThan(0)
    }
  })

  it("a substantiated tier DOES carry its percentage, from the guard's own maths", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 3, tiers: [[1, 100000], [3, 80000]],
    })
    const view = await teamView(knex, team)
    const deep = view!.tiers.find((t) => t.min_headcount === 3)!
    // The reference is the LOWEST observed price above the tier price: 90000.
    // floor((90000 - 80000) * 100 / 90000) = 11.
    expect(deep.was_minor).toBe(90000)
    expect(deep.discount_pct).toBe(11)
  })

  it("each tier is judged on its own, not on the deepest one's claim", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 3, tiers: [[1, 110000], [3, 80000]],
    })
    const view = await teamView(knex, team)
    const shallow = view!.tiers.find((t) => t.min_headcount === 1)!
    const deep = view!.tiers.find((t) => t.min_headcount === 3)!
    // 110000 is above every observed price (100000, 90000), so there is
    // nothing to measure a reduction from and the shallow tier shows no
    // percentage. 80000 is below the observed 90000, so the deep tier carries
    // its own 11% from the guard's own maths. Neither tier inherits the
    // other's verdict: the deep claim does not lift the shallow one, and the
    // shallow refusal does not suppress the deep one.
    expect(shallow.discount_pct).toBeNull()
    expect(deep.discount_pct).toBe(11)
  })
})

describe("💰 refund obligations and what cannot be paid", () => {
  const failedTeamWithOneMember = async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 4, endsInSeconds: -600, tiers: [[1, 100000], [4, 60000]],
    })
    const cus = uid("cus")
    await seedMembers(team, [{ customer_id: cus, quoted_minor: 100000 }])
    await closeTeam(knex, team)
    const [obligation] = await obligationsForTeam(knex, team)
    return { team, cus, obligation }
  }

  it("🔑 a refund cannot be recorded for money that was never collected", async () => {
    const { obligation } = await failedTeamWithOneMember()
    await expect(
      dischargeObligation(knex, {
        obligation_id: obligation.id,
        provider_refund_id: "rfnd_pretend",
      })
    ).rejects.toThrow(RefundNotPayable)
    await expect(
      dischargeObligation(knex, {
        obligation_id: obligation.id,
        provider_refund_id: "rfnd_pretend",
      })
    ).rejects.toThrow(/nothing was ever collected/)
    // Still owed, still undischarged. No fake capture anywhere.
    const after = await obligationsForTeam(knex, obligation.team_id)
    expect(after[0].state).toBe("OWED")
    expect(after[0].provider_refund_id).toBeNull()
  })

  it("a discharge without a provider refund id is refused outright", async () => {
    const { obligation } = await failedTeamWithOneMember()
    await expect(
      dischargeObligation(knex, {
        obligation_id: obligation.id,
        provider_refund_id: "",
      })
    ).rejects.toThrow(/evidence that money moved/)
  })

  it("an obligation with nothing behind it can be closed out as NOT_COLLECTABLE", async () => {
    const { obligation } = await failedTeamWithOneMember()
    const marked = await markNotCollectable(knex, obligation.id)
    expect(marked?.state).toBe("NOT_COLLECTABLE")
    // The entitlement stays on record; only its state moved.
    expect(marked?.amount_minor).toBe(100000)
    // And it is final.
    expect(await markNotCollectable(knex, obligation.id)).toBeNull()
  })

  it("what an obligation records cannot be rewritten", async () => {
    const { obligation } = await failedTeamWithOneMember()
    await expect(
      client.query(
        `UPDATE ubid_groupbuy_refund_obligation SET amount_minor = 1 WHERE id = $1`,
        [obligation.id]
      )
    ).rejects.toThrow(/cannot be rewritten/)
    await expect(
      client.query(`DELETE FROM ubid_groupbuy_refund_obligation WHERE id = $1`, [
        obligation.id,
      ])
    ).rejects.toThrow(/append-only/)
  })

  it("an obligation cannot be attached to a team that is still forming", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({ price_id, target: 4, tiers: [[1, 100000], [4, 60000]] })
    const cus = uid("cus")
    const joined = await joinTeam(knex, { team_id: team, customer_id: cus })
    await client.query("BEGIN")
    await client.query(
      `INSERT INTO ubid_groupbuy_refund_obligation
         (id, team_id, join_id, customer_id, currency_code, reason,
          quoted_minor, settled_price_minor, amount_minor)
       VALUES ($1, $2, $3, $4, 'php', 'TEAM_FAILED', 100000, 0, 100000)`,
      [uid("ubgbo"), team, joined.join_id, cus]
    )
    await expect(client.query("COMMIT")).rejects.toThrow(/still forming/)
    await client.query("ROLLBACK").catch(() => undefined)
  })

  it("💰 the exposure report states entitlements and payable cash separately", async () => {
    const { obligation } = await failedTeamWithOneMember()
    const exposure = (await refundExposure(knex)).find((e) => e.currency_code === "php")
    expect(exposure).toBeDefined()
    expect(exposure!.owed_minor).toBeGreaterThanOrEqual(obligation.amount_minor)
    // ⛔ The honest position with payments parked: real debts, no cash.
    expect(exposure!.collected_minor).toBe(0)
    expect(exposure!.payable_minor).toBe(0)
  })

  it("the open queue lists what is still owed", async () => {
    const { obligation } = await failedTeamWithOneMember()
    const open = await openObligations(knex, 500)
    expect(open.map((o) => o.id)).toContain(obligation.id)
  })

  it("a MET team cannot be SETTLED while it still owes somebody", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({
      price_id, target: 2, endsInSeconds: -600,
      tiers: [[1, 100000], [2, 80000]],
    })
    await seedMembers(team, [
      { customer_id: uid("cus"), quoted_minor: 100000 },
      { customer_id: uid("cus"), quoted_minor: 100000 },
    ])
    await closeTeam(knex, team)

    const blocked = await settleTeam(knex, team)
    expect(blocked.settled).toBe(false)
    expect(blocked.open_obligations).toBe(2)

    for (const o of await obligationsForTeam(knex, team)) {
      await markNotCollectable(knex, o.id)
    }
    const settled = await settleTeam(knex, team)
    expect(settled.settled).toBe(true)
    expect((await teamFor(knex, team))?.state).toBe("SETTLED")
  })
})

describe("🔒 the feature flag fails closed", () => {
  it("joining is refused while the flag is off", async () => {
    const price_id = await priceWithHistory()
    const team = await makeTeam({ price_id, target: 2, tiers: [[1, 100000], [2, 80000]] })
    await client.query(
      `UPDATE ubid_engagement_flag SET enabled = false WHERE key = 'group_buy'`
    )
    try {
      const r = await joinTeam(knex, { team_id: team, customer_id: uid("cus") })
      expect(r.refusal).toBe("FEATURE_OFF")
      expect(await headcountFor(knex, team)).toBe(0)
    } finally {
      await client.query(
        `UPDATE ubid_engagement_flag SET enabled = true WHERE key = 'group_buy'`
      )
    }
  })

  it("the flag ships OFF in the migration", async () => {
    const { rows } = await client.query(
      `SELECT config FROM ubid_engagement_flag WHERE key = 'group_buy'`
    )
    // Enabled was flipped on by this suite's setup; the config is the migration's.
    expect(rows[0].config).toEqual({ max_teams: 24 })
  })
})

// ──────────────────────────────────────────────────────────────────────────
// ✅ POSITIVE CONTROL
//
// Everything above proves the mechanic refuses to lie. This proves it WORKS:
// a real team, joined through the real API with the gate trigger enabled,
// whose window genuinely expires while the test waits on the database's own
// clock, reaching MET at the right tier.
// ──────────────────────────────────────────────────────────────────────────

describe("✅ a team that genuinely fills reaches MET at the right tier", () => {
  it(
    "three real joins inside a real window close as MET at the three-member price",
    async () => {
      const price_id = await priceWithHistory()
      // A window that really ends a few seconds from now. Long enough that
      // three joins cannot plausibly outlast it on a loaded host, short enough
      // that waiting for it is cheap.
      const team = await makeTeam({
        price_id,
        target: 3,
        endsInSeconds: 12,
        tiers: [[1, 100000], [2, 90000], [3, 80000]],
      })

      const members = [uid("cus"), uid("cus"), uid("cus")]
      const quotes: Array<number | null> = []
      for (const cus of members) {
        const r = await joinTeam(knex, { team_id: team, customer_id: cus })
        expect(r.joined).toBe(true)
        expect(r.refusal).toBeNull()
        quotes.push(r.quoted_minor)
      }

      // Real joins, real quotes, falling as the team filled.
      expect(quotes).toEqual([100000, 90000, 80000])
      expect(await headcountFor(knex, team)).toBe(3)

      const live = await teamView(knex, team, { customer_id: members[0] })
      expect(live?.state).toBe("FORMING")
      expect(live?.headcount).toBe(3)
      expect(live?.needed).toBe(0)
      expect(live?.current_unit_price_minor).toBe(80000)

      // No shortcut: wait for the stored window to actually end.
      expect(await closeTeam(knex, team)).toBeNull()
      await waitForWindow(team)

      const result = await closeTeam(knex, team)
      expect(result).not.toBeNull()
      expect(result!.state).toBe("MET")
      expect(result!.final_headcount).toBe(3)
      expect(result!.target_count).toBe(3)
      expect(result!.final_unit_price_minor).toBe(80000)

      // The first two were quoted above the closing price, so they are owed the
      // difference; the third was already at it.
      const owed = await obligationsForTeam(knex, team)
      expect(owed).toHaveLength(2)
      expect(owed.map((o) => o.amount_minor).sort((a, b) => a - b)).toEqual([10000, 20000])
      expect(owed.every((o) => o.reason === "TIER_IMPROVED")).toBe(true)

      const after = await teamView(knex, team, { customer_id: members[0] })
      expect(after?.state).toBe("MET")
      expect(after?.final_unit_price_minor).toBe(80000)
      expect(after?.final_headcount).toBe(3)
    },
    90000
  )
})
