/**
 * Ledger behaviour against a real PostgreSQL.
 *
 * These exercise the shipped migration and the shipped library, in a scratch
 * database this file creates and drops. They never touch the uBid database.
 *
 * Every refusal test asserts on the REFUSAL, not on the victim's row being
 * unchanged. A row that happens to look right proves nothing about whether the
 * request was denied -- that mistake masked a real defect in Phase 0.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { allocate } from "../allocation"
import { append, entriesForOrder, sellerBalance } from "../repo"
import { holdHours, recordCapture, recordRefund, refundableMinor, reconcileOrderGroup } from "../service"
import { failPayout, requestPayout, settlePayout } from "../payout"

const MIGRATION = path.join(__dirname, "../../../../../../ops/migrations/2026-09-04-ubid-ledger.sql")

const admin = () =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database: "postgres",
  })

const DB = `ubid_ledger_test_${Date.now()}`
let client: Client

/** Minimal knex-shaped adapter: the repo only ever calls `.raw(sql, binds)`. */
const knex = {
  raw: async (sql: string, binds: Record<string, unknown> = {}) => {
    const names: string[] = []
    // The negative lookbehind matters: `amount_minor::bigint` contains `:bigint`,
    // and a naive binder turns a cast into a placeholder.
    const text = sql.replace(/(?<!:):(\w+)/g, (_m, name) => {
      names.push(name)
      return `$${names.length}`
    })
    const res = await client.query(text, names.map((n) => binds[n]))
    return { rows: res.rows }
  },
}

const CAPTURE = "cap_test_1"

const tenThousandAllocation = () =>
  allocate({
    order_group_id: "ordgrp_1",
    payment_id: "pay_1",
    currency_code: "php",
    payment_amount: "10000",
    orders: [
      { id: "order_a", currency_code: "php", seller_id: "sel_a",
        items: [{ id: "item_a", subtotal: "6000" }], shipping_methods: [] },
      { id: "order_b", currency_code: "php", seller_id: "sel_b",
        items: [{ id: "item_b", subtotal: "4000" }], shipping_methods: [] },
    ],
    commission_lines: [
      { item_id: "item_a", amount: "600" },
      { item_id: "item_b", amount: "400" },
    ],
  })

beforeAll(async () => {
  const a = admin()
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()

  client = new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database: DB,
  })
  await client.connect()
  await client.query(fs.readFileSync(MIGRATION, "utf8"))
  await client.query(
    fs.readFileSync(MIGRATION.replace("ubid-ledger.sql", "ubid-payout-hold.sql"), "utf8")
  )
}, 60000)

afterAll(async () => {
  if (client) await client.end()
  const a = admin()
  await a.connect()
  await a.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`)
  await a.end()
}, 60000)

beforeEach(async () => {
  // TRUNCATE bypasses the row triggers, which is why the suite can reset.
  await client.query(`TRUNCATE ubid_ledger_entry`)
})

describe("the ledger is append-only", () => {
  it("REFUSES an UPDATE to a recorded entry", async () => {
    const [e] = await append(knex, [{
      kind: "SELLER_GROSS", seller_id: "sel_a", order_id: "order_a",
      currency_code: "php", amount_minor: 100, idempotency_key: "k1",
    }])
    await expect(
      client.query(`UPDATE ubid_ledger_entry SET amount_minor = 1 WHERE id = $1`, [e.id])
    ).rejects.toThrow(/append-only/)
  })

  it("REFUSES a DELETE of a recorded entry", async () => {
    const [e] = await append(knex, [{
      kind: "SELLER_GROSS", seller_id: "sel_a", order_id: "order_a",
      currency_code: "php", amount_minor: 100, idempotency_key: "k2",
    }])
    await expect(
      client.query(`DELETE FROM ubid_ledger_entry WHERE id = $1`, [e.id])
    ).rejects.toThrow(/append-only/)
  })

  it("REFUSES a zero-amount entry", async () => {
    await expect(append(knex, [{
      kind: "SELLER_GROSS", seller_id: "sel_a", currency_code: "php",
      amount_minor: 0, idempotency_key: "k3",
    }])).rejects.toThrow()
  })

  it("REFUSES an unexplained ADJUSTMENT", async () => {
    await expect(append(knex, [{
      kind: "ADJUSTMENT", seller_id: "sel_a", currency_code: "php",
      amount_minor: 500, idempotency_key: "k4",
    }])).rejects.toThrow()
  })
})

describe("the PHP 10,000 two-seller capture", () => {
  it("records each seller's own economics and reconciles exactly", async () => {
    await recordCapture(knex, tenThousandAllocation(), CAPTURE)

    const recon = await reconcileOrderGroup(knex, "ordgrp_1")
    expect(recon.payment_minor).toBe(1000000)
    expect(recon.attributed_minor).toBe(1000000)
    expect(recon.difference_minor).toBe(0)

    const a = await sellerBalance(knex, "sel_a", "php")
    const b = await sellerBalance(knex, "sel_b", "php")
    // 6,000 gross less 600 commission, and 4,000 less 400.
    expect(a.available_minor).toBe(540000)
    expect(b.available_minor).toBe(360000)
  })

  it("gives A only A's economics and B only B's", async () => {
    await recordCapture(knex, tenThousandAllocation(), CAPTURE)
    const aEntries = await entriesForOrder(knex, "order_a")
    expect(aEntries.every((e) => e.seller_id === "sel_a")).toBe(true)
    const bEntries = await entriesForOrder(knex, "order_b")
    expect(bEntries.every((e) => e.seller_id === "sel_b")).toBe(true)
  })

  it("uBid commission reconciles to the configured non-zero rate", async () => {
    await recordCapture(knex, tenThousandAllocation(), CAPTURE)
    const { rows } = await client.query(
      `SELECT COALESCE(SUM(-amount_minor),0)::bigint AS c FROM ubid_ledger_entry WHERE kind='UBID_COMMISSION'`
    )
    expect(Number(rows[0].c)).toBe(100000)
  })

  it("a REPLAYED capture creates no duplicate money", async () => {
    const first = await recordCapture(knex, tenThousandAllocation(), CAPTURE)
    const second = await recordCapture(knex, tenThousandAllocation(), CAPTURE)

    expect(first.length).toBeGreaterThan(0)
    // The replay must write nothing at all -- not "write and overwrite".
    expect(second.length).toBe(0)

    const a = await sellerBalance(knex, "sel_a", "php")
    expect(a.available_minor).toBe(540000)
    const recon = await reconcileOrderGroup(knex, "ordgrp_1")
    expect(recon.difference_minor).toBe(0)
  })
})

describe("refund isolation between sellers", () => {
  beforeEach(async () => {
    await recordCapture(knex, tenThousandAllocation(), CAPTURE)
  })

  it("B's refundable on A's order is ZERO", async () => {
    expect(await refundableMinor(knex, "sel_b", "order_a", "php")).toBe(0)
    expect(await refundableMinor(knex, "sel_a", "order_a", "php")).toBe(600000)
  })

  it("REFUSES seller B a refund against seller A's order", async () => {
    await expect(
      recordRefund(knex, {
        seller_id: "sel_b", order_id: "order_a", currency_code: "php",
        amount_minor: 100000, refund_id: "ref_x",
      })
    ).rejects.toThrow(/exceeds seller sel_b's remaining refundable 0/)

    // And A is untouched -- checked second, because the refusal is the proof.
    const a = await sellerBalance(knex, "sel_a", "php")
    expect(a.available_minor).toBe(540000)
  })

  it("REFUSES a seller refunding more than their own remaining amount", async () => {
    await expect(
      recordRefund(knex, {
        seller_id: "sel_a", order_id: "order_a", currency_code: "php",
        amount_minor: 600001, refund_id: "ref_y",
      })
    ).rejects.toThrow(/exceeds seller sel_a's remaining refundable 600000/)
  })

  it("REFUSES repeated refunds that together exceed the original allocation", async () => {
    await recordRefund(knex, {
      seller_id: "sel_a", order_id: "order_a", currency_code: "php",
      amount_minor: 400000, refund_id: "ref_1",
    })
    expect(await refundableMinor(knex, "sel_a", "order_a", "php")).toBe(200000)

    await expect(
      recordRefund(knex, {
        seller_id: "sel_a", order_id: "order_a", currency_code: "php",
        amount_minor: 200001, refund_id: "ref_2",
      })
    ).rejects.toThrow(/remaining refundable 200000/)
  })

  it("a partial refund of A touches A only, and releases A's commission in proportion", async () => {
    const before = await sellerBalance(knex, "sel_b", "php")
    await recordRefund(knex, {
      seller_id: "sel_a", order_id: "order_a", currency_code: "php",
      amount_minor: 300000, refund_id: "ref_partial",
    })

    const a = await sellerBalance(knex, "sel_a", "php")
    // 540,000 less the 300,000 refunded, plus half the 60,000 commission back.
    expect(a.available_minor).toBe(270000)

    const after = await sellerBalance(knex, "sel_b", "php")
    expect(after.available_minor).toBe(before.available_minor)
  })

  it("a replayed refund creates no duplicate debit", async () => {
    await recordRefund(knex, {
      seller_id: "sel_a", order_id: "order_a", currency_code: "php",
      amount_minor: 100000, refund_id: "ref_dup",
    })
    const balance = await sellerBalance(knex, "sel_a", "php")
    const replay = await recordRefund(knex, {
      seller_id: "sel_a", order_id: "order_a", currency_code: "php",
      amount_minor: 100000, refund_id: "ref_dup",
    })
    expect(replay.length).toBe(0)
    expect((await sellerBalance(knex, "sel_a", "php")).available_minor).toBe(balance.available_minor)
  })
})

describe("payouts", () => {
  beforeEach(async () => {
    await recordCapture(knex, tenThousandAllocation(), CAPTURE)
  })

  it("REFUSES a payout above available balance", async () => {
    await expect(
      requestPayout(knex, {
        seller_id: "sel_a", currency_code: "php",
        amount_minor: 540001, payout_id: "pout_over",
      })
    ).rejects.toThrow(/exceeds seller sel_a's available balance 540000/)
  })

  it("holds the balance the moment a payout is requested", async () => {
    await requestPayout(knex, {
      seller_id: "sel_a", currency_code: "php", amount_minor: 500000, payout_id: "pout_1",
    })
    expect((await sellerBalance(knex, "sel_a", "php")).available_minor).toBe(40000)
  })

  it("a failed payout releases the hold", async () => {
    await requestPayout(knex, {
      seller_id: "sel_a", currency_code: "php", amount_minor: 500000, payout_id: "pout_2",
    })
    await failPayout(knex, {
      seller_id: "sel_a", currency_code: "php", amount_minor: 500000,
      payout_id: "pout_2", reason: "provider rejected",
    })
    expect((await sellerBalance(knex, "sel_a", "php")).available_minor).toBe(540000)
  })

  it("a refund AFTER payout is a traceable debit, and may go negative", async () => {
    await requestPayout(knex, {
      seller_id: "sel_a", currency_code: "php", amount_minor: 540000, payout_id: "pout_3",
    })
    await settlePayout(knex, {
      seller_id: "sel_a", currency_code: "php", amount_minor: 540000, payout_id: "pout_3",
    })
    expect((await sellerBalance(knex, "sel_a", "php")).available_minor).toBe(0)

    await recordRefund(knex, {
      seller_id: "sel_a", order_id: "order_a", currency_code: "php",
      amount_minor: 600000, refund_id: "ref_after_payout", kind: "CHARGEBACK",
    })

    const a = await sellerBalance(knex, "sel_a", "php")
    // The seller now owes: the debit is recorded, not absorbed by the platform.
    expect(a.available_minor).toBeLessThan(0)

    const { rows } = await client.query(
      `SELECT kind FROM ubid_ledger_entry WHERE seller_id='sel_a' ORDER BY created_at, id`
    )
    const kinds = rows.map((r: { kind: string }) => r.kind)
    expect(kinds).toContain("PAYOUT")
    expect(kinds).toContain("CHARGEBACK")
  })
})

describe("the full ADR-008 acceptance reconciliation", () => {
  it("PHP 10,000 splits to the exact required figures with nothing left over", async () => {
    await recordCapture(knex, tenThousandAllocation(), CAPTURE)

    const q = async (sql: string) => (await client.query(sql)).rows[0]

    const aGross = await q(
      `SELECT COALESCE(SUM(amount_minor),0)::bigint AS v FROM ubid_ledger_entry
        WHERE seller_id='sel_a' AND kind='SELLER_GROSS'`)
    const aComm = await q(
      `SELECT COALESCE(SUM(-amount_minor),0)::bigint AS v FROM ubid_ledger_entry
        WHERE seller_id='sel_a' AND kind='UBID_COMMISSION'`)
    const bGross = await q(
      `SELECT COALESCE(SUM(amount_minor),0)::bigint AS v FROM ubid_ledger_entry
        WHERE seller_id='sel_b' AND kind='SELLER_GROSS'`)
    const bComm = await q(
      `SELECT COALESCE(SUM(-amount_minor),0)::bigint AS v FROM ubid_ledger_entry
        WHERE seller_id='sel_b' AND kind='UBID_COMMISSION'`)

    expect(Number(aGross.v)).toBe(600000)   // A gross PHP 6,000
    expect(Number(aComm.v)).toBe(60000)     // uBid commission from A PHP 600
    expect(Number(bGross.v)).toBe(400000)   // B gross PHP 4,000
    expect(Number(bComm.v)).toBe(40000)     // uBid commission from B PHP 400

    const a = await sellerBalance(knex, "sel_a", "php")
    const b = await sellerBalance(knex, "sel_b", "php")
    expect(a.available_minor).toBe(540000)  // A balance PHP 5,400
    expect(b.available_minor).toBe(360000)  // B balance PHP 3,600

    // Total seller balances PHP 9,000, uBid commission PHP 1,000.
    expect(a.available_minor + b.available_minor).toBe(900000)
    expect(Number(aComm.v) + Number(bComm.v)).toBe(100000)

    // Reconciliation PHP 10,000 exactly, remainder zero.
    const recon = await reconcileOrderGroup(knex, "ordgrp_1")
    expect(recon.payment_minor).toBe(1000000)
    expect(recon.attributed_minor).toBe(1000000)
    expect(recon.difference_minor).toBe(0)

    // Seller balances plus uBid's fee account for every centavo the buyer paid.
    expect(
      a.available_minor + b.available_minor + Number(aComm.v) + Number(bComm.v)
    ).toBe(recon.payment_minor)
  })

  it("a negotiated Deal Check price and a public price reconcile side by side", async () => {
    // A sold at a negotiated PHP 5,000 (down from 6,000); B sold at list price.
    const negotiated = allocate({
      order_group_id: "ordgrp_dc",
      payment_id: "pay_dc",
      currency_code: "php",
      payment_amount: "9000",
      orders: [
        { id: "order_dc_a", currency_code: "php", seller_id: "sel_a",
          items: [{ id: "item_dc_a", subtotal: "5000" }], shipping_methods: [] },
        { id: "order_dc_b", currency_code: "php", seller_id: "sel_b",
          items: [{ id: "item_dc_b", subtotal: "4000" }], shipping_methods: [] },
      ],
      commission_lines: [
        { item_id: "item_dc_a", amount: "500" },
        { item_id: "item_dc_b", amount: "400" },
      ],
    })
    await recordCapture(knex, negotiated, "cap_dc")

    const a = await sellerBalance(knex, "sel_a", "php")
    const b = await sellerBalance(knex, "sel_b", "php")
    // The negotiated price is the seller's gross: 5,000 less 500 commission.
    expect(a.available_minor).toBe(450000)
    expect(b.available_minor).toBe(360000)

    const recon = await reconcileOrderGroup(knex, "ordgrp_dc")
    expect(recon.difference_minor).toBe(0)
  })

  it("seller-attributed shipping is accounted for exactly, per seller", async () => {
    const withShipping = allocate({
      order_group_id: "ordgrp_ship",
      payment_id: "pay_ship",
      currency_code: "php",
      payment_amount: "10250",
      orders: [
        { id: "order_s_a", currency_code: "php", seller_id: "sel_a",
          items: [{ id: "item_s_a", subtotal: "6000" }],
          shipping_methods: [{ id: "sm_a", subtotal: "150" }] },
        { id: "order_s_b", currency_code: "php", seller_id: "sel_b",
          items: [{ id: "item_s_b", subtotal: "4000" }],
          shipping_methods: [{ id: "sm_b", subtotal: "100" }] },
      ],
      commission_lines: [],
    })
    await recordCapture(knex, withShipping, "cap_ship")

    const { rows } = await client.query(
      `SELECT seller_id, amount_minor FROM ubid_ledger_entry
        WHERE kind='SHIPPING' ORDER BY seller_id`
    )
    expect(rows.map((r: { seller_id: string; amount_minor: string }) =>
      [r.seller_id, Number(r.amount_minor)])).toEqual([
      ["sel_a", 15000],
      ["sel_b", 10000],
    ])

    const recon = await reconcileOrderGroup(knex, "ordgrp_ship")
    expect(recon.payment_minor).toBe(1025000)
    expect(recon.difference_minor).toBe(0)
  })

  it("a duplicate ledger event of ANY kind creates zero duplicate money", async () => {
    await recordCapture(knex, tenThousandAllocation(), CAPTURE)
    const before = await client.query(
      `SELECT COALESCE(SUM(amount_minor),0)::bigint AS v FROM ubid_ledger_entry`)

    // Same capture, same refund, same payout request -- three replays.
    await recordCapture(knex, tenThousandAllocation(), CAPTURE)
    await recordRefund(knex, {
      seller_id: "sel_a", order_id: "order_a", currency_code: "php",
      amount_minor: 100000, refund_id: "ref_replay",
    })
    await recordRefund(knex, {
      seller_id: "sel_a", order_id: "order_a", currency_code: "php",
      amount_minor: 100000, refund_id: "ref_replay",
    })
    await requestPayout(knex, {
      seller_id: "sel_b", currency_code: "php", amount_minor: 100000, payout_id: "pout_replay",
    })
    await requestPayout(knex, {
      seller_id: "sel_b", currency_code: "php", amount_minor: 100000, payout_id: "pout_replay",
    })

    const after = await client.query(
      `SELECT COALESCE(SUM(amount_minor),0)::bigint AS v FROM ubid_ledger_entry`)

    // One refund (-100,000, plus 10,000 commission released) and one payout
    // hold (-100,000) -- each applied exactly once despite being sent twice.
    expect(Number(after.rows[0].v) - Number(before.rows[0].v)).toBe(-190000)
  })
})


describe("the configurable payout hold", () => {
  it("defaults to no hold, so behaviour is unchanged until it is set", () => {
    expect(holdHours({})).toBe(0)
    expect(holdHours({ UBID_PAYOUT_HOLD_HOURS: "" })).toBe(0)
  })

  it("REFUSES a malformed hold rather than treating it as none", () => {
    // A typo must not release funds early.
    expect(() => holdHours({ UBID_PAYOUT_HOLD_HOURS: "soon" })).toThrow(/not a non-negative number/)
    expect(() => holdHours({ UBID_PAYOUT_HOLD_HOURS: "-3" })).toThrow()
  })

  it("with no hold, earnings are immediately withdrawable", async () => {
    await recordCapture(knex, tenThousandAllocation(), CAPTURE, 0)
    const a = await sellerBalance(knex, "sel_a", "php")
    expect(a.available_minor).toBe(540000)
    expect(a.pending_minor).toBe(0)
  })

  it("with a hold, earnings are held but commission is debited immediately", async () => {
    await recordCapture(knex, tenThousandAllocation(), CAPTURE, 72)
    const a = await sellerBalance(knex, "sel_a", "php")

    // Gross is held; the commission debit is not, so the seller never sees a
    // moment where they appear to be owed more than they are.
    expect(a.pending_minor).toBe(600000)
    expect(a.available_minor).toBe(-60000)
    expect(a.balance_minor).toBe(540000)
  })

  it("a held balance CANNOT be paid out", async () => {
    await recordCapture(knex, tenThousandAllocation(), CAPTURE, 72)
    await expect(
      requestPayout(knex, {
        seller_id: "sel_a", currency_code: "php", amount_minor: 1, payout_id: "pout_held",
      })
    ).rejects.toThrow(/exceeds seller sel_a's available balance/)
  })

  it("the hold RELEASES itself when the moment passes — no mutation involved", async () => {
    // Availability is a function of time, not a state transition somebody has
    // to remember to run, so an entry whose release point has already passed is
    // withdrawable without anything having touched it.
    await client.query(
      `INSERT INTO ubid_ledger_entry
         (id, kind, state, seller_id, order_id, currency_code, amount_minor,
          idempotency_key, available_at)
       VALUES ('ubl_past', 'SELLER_GROSS', 'PENDING', 'sel_past', 'order_past',
               'php', 100000, 'k_past', now() - interval '1 hour'),
              ('ubl_future', 'SELLER_GROSS', 'PENDING', 'sel_past', 'order_past',
               'php', 250000, 'k_future', now() + interval '72 hours')`
    )

    const b = await sellerBalance(knex, "sel_past", "php")
    expect(b.available_minor).toBe(100000)   // released by the clock
    expect(b.pending_minor).toBe(250000)     // still held
    expect(b.balance_minor).toBe(350000)     // both are owed
  })

  it("the database REFUSES a PENDING entry with no release time", async () => {
    await expect(
      client.query(
        `INSERT INTO ubid_ledger_entry
           (id, kind, state, seller_id, currency_code, amount_minor, idempotency_key)
         VALUES ('ubl_bad', 'SELLER_GROSS', 'PENDING', 'sel_x', 'php', 1, 'k_bad')`
      )
    ).rejects.toThrow()
  })
})
