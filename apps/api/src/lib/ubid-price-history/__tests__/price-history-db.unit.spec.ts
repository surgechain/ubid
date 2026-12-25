/**
 * C-12 · Price history, against a real PostgreSQL.
 *
 * The central claim under test: every price uBid showed is recorded no matter
 * which code path wrote it, and no discount can be claimed that history cannot
 * back. The tests write to `price` with raw SQL on purpose — that is the write
 * path an application-layer recorder would have missed.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import {
  establishBaseline, findDivergedPrices, findUnrecordedPrices, highestRecorded,
  historyFor, priceAt, substantiateDiscount, UnsubstantiatedClaim,
} from "../index"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_pricehist_test_${Date.now()}`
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

/** A minimal stand-in for Medusa's `price` table, with the columns we read. */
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

const insertPrice = (id: string, amount: number, over: Record<string, unknown> = {}) =>
  client.query(
    `INSERT INTO price (id, price_set_id, currency_code, amount, price_list_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, over.price_set_id ?? "pset_1", over.currency_code ?? "php", amount, over.price_list_id ?? null]
  )

beforeAll(async () => {
  const a = conn("postgres")
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()
  client = conn(DB)
  await client.connect()
  await client.query(PRICE_TABLE)
  await client.query(
    fs.readFileSync(path.join(MIGRATIONS, "2026-09-04-ubid-price-history.sql"), "utf8")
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
  await client.query("DELETE FROM price")
  await client.query("ALTER TABLE ubid_price_history DISABLE TRIGGER ubid_ph_no_delete")
  await client.query("DELETE FROM ubid_price_history")
  await client.query("ALTER TABLE ubid_price_history ENABLE TRIGGER ubid_ph_no_delete")
})

describe("capture happens no matter who writes", () => {
  it("records a price the moment it is created", async () => {
    await insertPrice("price_1", 1234.0)
    const h = await historyFor(knex, "price_1")
    expect(h).toHaveLength(1)
    expect(h[0].change_type).toBe("CREATED")
    // Integer minor units, the same convention as the money core.
    expect(Number(h[0].amount_minor)).toBe(123400)
    expect(h[0].previous_amount_minor).toBeNull()
  })

  it("records an UPDATE with what it changed FROM", async () => {
    await insertPrice("price_2", 1000)
    await client.query(`UPDATE price SET amount = 800 WHERE id = 'price_2'`)
    const h = await historyFor(knex, "price_2")
    expect(h).toHaveLength(2)
    expect(h[1].change_type).toBe("UPDATED")
    expect(Number(h[1].amount_minor)).toBe(80000)
    expect(Number(h[1].previous_amount_minor)).toBe(100000)
  })

  it("🔑 captures a RAW SQL write — the path an app-layer recorder would miss", async () => {
    // No workflow, no module, no application code. Straight into the table.
    await client.query(
      `INSERT INTO price (id, price_set_id, currency_code, amount) VALUES ('price_raw','pset_9','php', 555)`
    )
    expect(await historyFor(knex, "price_raw")).toHaveLength(1)
  })

  it("records a SOFT delete as a withdrawal, not as silence", async () => {
    await insertPrice("price_3", 900)
    await client.query(`UPDATE price SET deleted_at = now() WHERE id = 'price_3'`)
    const h = await historyFor(knex, "price_3")
    expect(h[1].change_type).toBe("DELETED")
    expect(h[1].amount_minor).toBeNull()
    expect(Number(h[1].previous_amount_minor)).toBe(90000)
  })

  it("records a HARD delete too", async () => {
    await insertPrice("price_4", 700)
    await client.query(`DELETE FROM price WHERE id = 'price_4'`)
    const h = await historyFor(knex, "price_4")
    expect(h).toHaveLength(2)
    expect(h[1].change_type).toBe("DELETED")
  })

  it("does NOT record a write that changed nothing a buyer could see", async () => {
    await insertPrice("price_5", 500)
    await client.query(`UPDATE price SET title = 'renamed' WHERE id = 'price_5'`)
    // A no-op write is not history; recording it would pad the record with
    // events no buyer experienced.
    expect(await historyFor(knex, "price_5")).toHaveLength(1)
  })

  it("records a move onto a price list — the Flash Deals mechanic", async () => {
    await insertPrice("price_6", 2000)
    await client.query(`UPDATE price SET price_list_id = 'plist_flash' WHERE id = 'price_6'`)
    const h = await historyFor(knex, "price_6")
    expect(h).toHaveLength(2)
    expect(h[1].price_list_id).toBe("plist_flash")
  })

  it("rounds to minor units rather than truncating", async () => {
    await insertPrice("price_7", 1234.005)
    // Truncating would record a centavo nobody was charged.
    expect(Number((await historyFor(knex, "price_7"))[0].amount_minor)).toBe(123401)
  })
})

describe("history is append-only", () => {
  it("refuses UPDATE", async () => {
    await insertPrice("price_8", 100)
    await expect(client.query(`UPDATE ubid_price_history SET amount_minor = 1`))
      .rejects.toThrow(/append-only/)
  })

  it("refuses DELETE", async () => {
    await insertPrice("price_9", 100)
    await expect(client.query(`DELETE FROM ubid_price_history`)).rejects.toThrow(/append-only/)
  })

  it("refuses a live price with no amount", async () => {
    await expect(client.query(
      `INSERT INTO ubid_price_history (price_id, currency_code, change_type)
       VALUES ('x','php','CREATED')`
    )).rejects.toThrow(/ubid_ph_amount_ck/)
  })
})

describe("recording never breaks selling", () => {
  it("a price write still succeeds if the history table is unwritable", async () => {
    // The trade this design makes: a lost history row is a gap we can detect;
    // a failed price write is a seller who cannot trade.
    await client.query(`ALTER TABLE ubid_price_history ADD CONSTRAINT tmp_break CHECK (false) NOT VALID`)
    await client.query(`ALTER TABLE ubid_price_history VALIDATE CONSTRAINT tmp_break`)
    await expect(insertPrice("price_resilient", 4242)).resolves.toBeTruthy()
    const { rows } = await knex.raw(`SELECT amount FROM price WHERE id = 'price_resilient'`)
    expect(Number(rows[0].amount)).toBe(4242)
    // Swallowing the trigger error is only acceptable because the gap it
    // leaves is detectable afterwards. Asserted here, in the same test, so it
    // cannot be separated from the state that created it.
    const missing = await findUnrecordedPrices(knex)
    expect(missing.map((m) => m.price_id)).toContain("price_resilient")

    await client.query(`ALTER TABLE ubid_price_history DROP CONSTRAINT tmp_break`)
  })
})

describe("baseline: where history honestly starts", () => {
  it("records today's prices once, marked BASELINE", async () => {
    await client.query(`ALTER TABLE price DISABLE TRIGGER ubid_price_recorder_ins`)
    await insertPrice("pre_1", 100)
    await insertPrice("pre_2", 200)
    await client.query(`ALTER TABLE price ENABLE TRIGGER ubid_price_recorder_ins`)

    const r = await establishBaseline(knex)
    expect(r.recorded).toBe(2)
    expect((await historyFor(knex, "pre_1"))[0].change_type).toBe("BASELINE")
  })

  it("is idempotent — a second baseline would imply a change that never happened", async () => {
    await client.query(`ALTER TABLE price DISABLE TRIGGER ubid_price_recorder_ins`)
    await insertPrice("pre_3", 100)
    await client.query(`ALTER TABLE price ENABLE TRIGGER ubid_price_recorder_ins`)
    await establishBaseline(knex)
    const second = await establishBaseline(knex)
    expect(second.skipped).toBe(true)
    expect(await historyFor(knex, "pre_3")).toHaveLength(1)
  })
})

describe("reconstructing what a buyer would have paid", () => {
  it("returns the amount in force at a moment", async () => {
    await insertPrice("price_t", 1000)
    const t1 = new Date()
    await new Promise((r) => setTimeout(r, 20))
    await client.query(`UPDATE price SET amount = 600 WHERE id = 'price_t'`)

    expect((await priceAt(knex, "price_t", t1))!.amount_minor).toBe(100000)
    expect((await priceAt(knex, "price_t", new Date()))!.amount_minor).toBe(60000)
  })

  it("returns NULL before recording began, rather than guessing", async () => {
    await insertPrice("price_u", 1000)
    const before = new Date(Date.now() - 86400000)
    // The whole point of C-12: uBid never claims a price it did not record.
    expect(await priceAt(knex, "price_u", before)).toBeNull()
  })

  it("🔑 a WITHDRAWN price reads back as null, never as ₱0", async () => {
    // A DELETED row carries no amount — the price was withdrawn, not reduced
    // to zero. `toMinor` must pass that NULL through. If it coerces to 0 the
    // caller is handed a concrete price claim ("it was ₱0.00") for a moment
    // nobody was ever offered anything, which is precisely the number C-12
    // exists to refuse.
    await insertPrice("price_gone", 1000)
    await client.query(`UPDATE price SET deleted_at = now() WHERE id = 'price_gone'`)

    const at = await priceAt(knex, "price_gone", new Date())
    expect(at).not.toBeNull()
    expect(at!.change_type).toBe("DELETED")
    expect(at!.amount_minor).toBeNull()
    // Explicitly not the zero a coercion would produce.
    expect(at!.amount_minor).not.toBe(0)
  })

  it("reports the highest price actually recorded in a window", async () => {
    await insertPrice("price_v", 1000)
    await client.query(`UPDATE price SET amount = 1500 WHERE id = 'price_v'`)
    await client.query(`UPDATE price SET amount = 900 WHERE id = 'price_v'`)
    expect(await highestRecorded(knex, "price_v", new Date(Date.now() - 60000))).toBe(150000)
  })
})

describe("a discount claim must be backed, or refused", () => {
  const since = () => new Date(Date.now() - 3600000)

  it("substantiates a real drop and computes the percentage", async () => {
    await insertPrice("price_d1", 2000)
    await client.query(`UPDATE price SET amount = 1500 WHERE id = 'price_d1'`)
    const s = await substantiateDiscount(knex, "price_d1", 150000, since())
    expect(s.was_minor).toBe(200000)
    expect(s.now_minor).toBe(150000)
    expect(s.discount_pct).toBe(25)
  })

  it("rounds the percentage DOWN — overstating a discount is the error that matters", async () => {
    await insertPrice("price_d2", 1000)
    await client.query(`UPDATE price SET amount = 667 WHERE id = 'price_d2'`)
    // 33.3% exactly; must not present as 34.
    expect((await substantiateDiscount(knex, "price_d2", 66700, since())).discount_pct).toBe(33)
  })

  it("🔑 rounds DOWN rather than to nearest — 66.67% is 66, never 67", async () => {
    // The 33.3% case above cannot tell floor from round: both yield 33. This
    // one can. Rounding to nearest here would advertise a 67% cut the seller
    // never made, which is the direction a regulator cares about.
    await insertPrice("price_d6", 3000)
    await client.query(`UPDATE price SET amount = 1000 WHERE id = 'price_d6'`)
    expect((await substantiateDiscount(knex, "price_d6", 100000, since())).discount_pct).toBe(66)
  })

  it("🔑 does not shed a whole point to float drift on an EXACT percentage", async () => {
    // ₱1000 → ₱710 is exactly 29%. Dividing before multiplying computes
    // 28.999999999999996, and the floor then served 28 — honest, but wrong by a
    // point, and wrong in ~400 of 20k sampled amount pairs. Integer-first
    // arithmetic is exact, so an exact percentage survives the floor intact.
    await insertPrice("price_d7", 1000)
    await client.query(`UPDATE price SET amount = 710 WHERE id = 'price_d7'`)
    expect((await substantiateDiscount(knex, "price_d7", 71000, since())).discount_pct).toBe(29)
  })

  it("🔑 stays exact at a second drifting pair, and still floors a true fraction", async () => {
    // ₱100 → ₱43 is exactly 57% (float: 56.99999999999999 → 56). The same
    // history also pins the floor: against ₱100 a ₱43.50 price is 56.5%, and
    // must present as 56.
    await insertPrice("price_d8", 100)
    await client.query(`UPDATE price SET amount = 43 WHERE id = 'price_d8'`)
    expect((await substantiateDiscount(knex, "price_d8", 4300, since())).discount_pct).toBe(57)
    expect((await substantiateDiscount(knex, "price_d8", 4350, since())).discount_pct).toBe(56)
  })

  it("REFUSES when nothing was recorded in the window", async () => {
    await insertPrice("price_d3", 1000)
    await expect(
      substantiateDiscount(knex, "price_d3", 80000, new Date(Date.now() + 60000))
    ).rejects.toThrow(UnsubstantiatedClaim)
  })

  it("🔑 REFUSES to use a BASELINE as a 'was' price", async () => {
    // A baseline is where recording began, not a price we watched anyone be
    // offered. Claiming a discount from it asserts knowledge of a period we
    // have none of.
    await client.query(`ALTER TABLE price DISABLE TRIGGER ubid_price_recorder_ins`)
    await insertPrice("price_d4", 2000)
    await client.query(`ALTER TABLE price ENABLE TRIGGER ubid_price_recorder_ins`)
    await establishBaseline(knex)
    await expect(substantiateDiscount(knex, "price_d4", 100000, since()))
      .rejects.toThrow(/only a BASELINE exists/)
  })

  it("REFUSES when the price never actually went down", async () => {
    await insertPrice("price_d5", 1000)
    await client.query(`UPDATE price SET amount = 1200 WHERE id = 'price_d5'`)
    await expect(substantiateDiscount(knex, "price_d5", 120000, since()))
      .rejects.toThrow(/there is no discount/)
  })

  it("REFUSES for a price with no history at all", async () => {
    await expect(substantiateDiscount(knex, "price_never", 100, since()))
      .rejects.toThrow(UnsubstantiatedClaim)
  })

  it("🔑 REFUSES a 'was' manufactured by raising the price and dropping it back", async () => {
    // 2000 for weeks, 9000 for one HTTP round trip, 2000 again, then a deal a
    // peso under base. The old maximum-in-window rule served "was 9000, −77%".
    await insertPrice("price_spike", 2000)
    await client.query(`UPDATE price SET amount = 9000 WHERE id = 'price_spike'`)
    await client.query(`UPDATE price SET amount = 2000 WHERE id = 'price_spike'`)
    await expect(substantiateDiscount(knex, "price_spike", 199900, since()))
      .rejects.toThrow(UnsubstantiatedClaim)
  })

  it("🔑 draws the reference from the LOWEST price above the deal, not the spike", async () => {
    await insertPrice("price_spike2", 2000)
    await client.query(`UPDATE price SET amount = 9000 WHERE id = 'price_spike2'`)
    await client.query(`UPDATE price SET amount = 2000 WHERE id = 'price_spike2'`)
    const s = await substantiateDiscount(knex, "price_spike2", 100000, since())
    expect(s.was_minor).toBe(200000)
    expect(s.discount_pct).toBe(50)
  })

  it("REFUSES a discount that rounds down to 0% — a 0% strikethrough is not a sale", async () => {
    await insertPrice("price_zero", 2000)
    await client.query(`UPDATE price SET amount = 1800 WHERE id = 'price_zero'`)
    // One centavo under the reference: real, and not worth a strikethrough.
    await expect(substantiateDiscount(knex, "price_zero", 179999, since()))
      .rejects.toThrow(/rounds down to 0%/)
  })

  it("still substantiates a genuine drop from a long-standing price", async () => {
    await insertPrice("price_long", 2500)
    await client.query(`UPDATE price SET amount = 1250 WHERE id = 'price_long'`)
    const s = await substantiateDiscount(knex, "price_long", 125000, since())
    expect(s.was_minor).toBe(250000)
    expect(s.discount_pct).toBe(50)
  })

  it("🔑 never uses a BASELINE as the reference even when an observed change exists", async () => {
    // The baseline (2000) is the lowest amount above the current price, so a
    // reference rule that merely took the window minimum would land on it. It
    // is not a price anyone was watched being offered, so the reference has to
    // be the lowest OBSERVED price above the current one instead — 2500.
    await client.query(`ALTER TABLE price DISABLE TRIGGER ubid_price_recorder_ins`)
    await insertPrice("price_bl2", 2000)
    await client.query(`ALTER TABLE price ENABLE TRIGGER ubid_price_recorder_ins`)
    await establishBaseline(knex)
    await client.query(`UPDATE price SET amount = 3000 WHERE id = 'price_bl2'`)
    await client.query(`UPDATE price SET amount = 2500 WHERE id = 'price_bl2'`)
    const s = await substantiateDiscount(knex, "price_bl2", 100000, since())
    expect(s.was_minor).toBe(250000)
    expect(s.was_minor).not.toBe(200000)
    expect(s.discount_pct).toBe(60)
  })
})

describe("reconciliation", () => {
  it("finds nothing wrong on a healthy record", async () => {
    await insertPrice("price_ok", 1000)
    expect(await findUnrecordedPrices(knex)).toEqual([])
    expect(await findDivergedPrices(knex)).toEqual([])
  })

  it("detects a live price whose latest record disagrees", async () => {
    await insertPrice("price_div", 1000)
    // Simulate a write that escaped recording.
    await client.query(`ALTER TABLE price DISABLE TRIGGER ubid_price_recorder_upd`)
    await client.query(`UPDATE price SET amount = 400 WHERE id = 'price_div'`)
    await client.query(`ALTER TABLE price ENABLE TRIGGER ubid_price_recorder_upd`)

    const diverged = await findDivergedPrices(knex)
    const hit = diverged.find((d) => d.price_id === "price_div")
    expect(hit).toBeTruthy()
    expect(hit!.live_minor).toBe(40000)
    expect(hit!.recorded_minor).toBe(100000)
  })

  it("🔑 reports an unknown recorded amount as null, not as a ₱0 record", async () => {
    // Withdraw then restore. Restoring changes nothing a buyer could see, so
    // the recorder writes no row (by design) and the newest record for this
    // live price stays the DELETED one, whose amount is NULL. The sweep must
    // say "we have no recorded amount" — reporting 0 would read as "we
    // recorded a ₱0 price", turning an absence of evidence into evidence.
    await insertPrice("price_restored", 1000)
    await client.query(`UPDATE price SET deleted_at = now() WHERE id = 'price_restored'`)
    await client.query(`UPDATE price SET deleted_at = NULL WHERE id = 'price_restored'`)

    const hit = (await findDivergedPrices(knex)).find(
      (d) => d.price_id === "price_restored"
    )
    expect(hit).toBeTruthy()
    expect(hit!.live_minor).toBe(100000)
    expect(hit!.recorded_minor).toBeNull()
    expect(hit!.recorded_minor).not.toBe(0)
  })

  it("is not blind in the other direction — a matching record reports clean", async () => {
    // Positive control: the detector must be capable of saying "fine", or a
    // green reconciliation proves nothing.
    await insertPrice("price_clean", 250)
    const diverged = await findDivergedPrices(knex)
    expect(diverged.find((d) => d.price_id === "price_clean")).toBeUndefined()
  })
})
