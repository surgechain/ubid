/**
 * The provider-event → ledger pipeline, against a real PostgreSQL.
 *
 * These are the four failure modes ADR-009 §4.3 has to survive: duplicate
 * delivery, out-of-order delivery, a crash mid-post, and partial posting.
 * Each is exercised against the shipped migrations and the frozen ledger core.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { sellerBalance } from "../../ubid-ledger/repo"
import { toMinor } from "../../ubid-ledger/money"
import { reconcileOrderGroup } from "../../ubid-ledger/service"
import * as inbox from "../inbox"
import { postEvent, postPending, type AllocationLoader } from "../post"
import { reconcileCaptures } from "../reconcile"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_pipeline_test_${Date.now()}`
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

const ALLOCATION = {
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
}

const loader: AllocationLoader = async () => ALLOCATION
const noOrders: AllocationLoader = async () => null

const captureEvent = (id = "cap_x1") => ({
  provider: "xendit",
  provider_event_id: id,
  event_type: "payment.succeeded",
  payload: {
    id,
    amount: 10000,
    currency: "PHP",
    metadata: { ubid_order_group_id: "ordgrp_1", ubid_payment_id: "pay_1" },
  },
  signature_verified: true,
})

const refundEvent = (id: string, amount: number) => ({
  provider: "xendit",
  provider_event_id: id,
  event_type: "refund.succeeded",
  payload: {
    id,
    amount,
    currency: "PHP",
    metadata: {
      ubid_order_group_id: "ordgrp_1",
      ubid_order_id: "order_a",
      ubid_seller_id: "sel_a",
    },
  },
  signature_verified: true,
})

beforeAll(async () => {
  const a = conn("postgres")
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()

  client = conn(DB)
  await client.connect()
  for (const f of [
    "2026-09-04-ubid-ledger.sql",
    "2026-09-04-ubid-payout-hold.sql",
    "2026-09-04-ubid-payment-event.sql",
  ]) {
    await client.query(fs.readFileSync(path.join(MIGRATIONS, f), "utf8"))
  }
}, 60000)

afterAll(async () => {
  if (client) await client.end()
  const a = conn("postgres")
  await a.connect()
  await a.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`)
  await a.end()
}, 60000)

beforeEach(async () => {
  await client.query(`TRUNCATE ubid_ledger_entry`)
  await client.query(`TRUNCATE ubid_payment_event`)
})

describe("the inbox makes an event durable before it is acted on", () => {
  it("records a delivery and reports it accepted", async () => {
    const { accepted, row } = await inbox.record(knex, captureEvent())
    expect(accepted).toBe(true)
    expect(row!.status).toBe("PENDING")
  })

  it("a REDELIVERY is not accepted twice and writes no second row", async () => {
    await inbox.record(knex, captureEvent())
    const second = await inbox.record(knex, captureEvent())
    expect(second.accepted).toBe(false)

    const { rows } = await client.query(`SELECT count(*)::int AS n FROM ubid_payment_event`)
    expect(rows[0].n).toBe(1)
  })

  it("REFUSES an event with no provider id, which could not be deduplicated", async () => {
    await expect(
      inbox.record(knex, { ...captureEvent(), provider_event_id: "" })
    ).rejects.toThrow(/cannot be deduplicated/)
  })

  it("the database REFUSES to mark an unverified event POSTED", async () => {
    const { row } = await inbox.record(knex, { ...captureEvent("cap_unverified"), signature_verified: false })
    await expect(
      client.query(
        `UPDATE ubid_payment_event SET status='POSTED', posted_at=now() WHERE id=$1`,
        [row!.id]
      )
    ).rejects.toThrow()
  })
})

describe("duplicate delivery creates zero duplicate money", () => {
  it("posting the same capture twice writes one set of entries", async () => {
    const { row } = await inbox.record(knex, captureEvent())
    const first = await postEvent(knex, row!, loader)
    expect(first.status).toBe("POSTED")
    expect(first.entries).toBe(5)

    // Force a re-post of the very same event, as a crashed worker would.
    await client.query(`UPDATE ubid_payment_event SET status='PENDING', posted_at=NULL WHERE id=$1`, [row!.id])
    const again = await postEvent(knex, { ...row!, status: "PENDING" }, loader)

    expect(again.status).toBe("POSTED")
    expect(again.entries).toBe(0)   // idempotency key collided; nothing written

    const a = await sellerBalance(knex, "sel_a", "php")
    expect(a.available_minor).toBe(540000)
    expect((await reconcileOrderGroup(knex, "ordgrp_1")).difference_minor).toBe(0)
  })
})

describe("out-of-order delivery does not corrupt accounting", () => {
  it("a refund arriving BEFORE its capture is held, not applied", async () => {
    const { row } = await inbox.record(knex, refundEvent("ref_early", 3000))
    const outcome = await postEvent(knex, row!, loader)

    // Refused by the frozen refundable cap, and kept for a later attempt.
    expect(outcome.status).toBe("PENDING")
    expect(outcome.reason).toMatch(/exceeds seller sel_a's remaining refundable 0/)

    const { rows } = await client.query(`SELECT count(*)::int AS n FROM ubid_ledger_entry`)
    expect(rows[0].n).toBe(0)
  })

  it("and applies correctly once the capture arrives — order is RECOVERED", async () => {
    await inbox.record(knex, refundEvent("ref_early", 3000))
    await inbox.record(knex, captureEvent())

    // First sweep: refund is not postable yet, capture is.
    const one = await postPending(knex, loader)
    expect(one.posted).toBe(1)
    expect(one.pending).toBe(1)

    // Second sweep: the refund now has economics to work against.
    const two = await postPending(knex, loader)
    expect(two.posted).toBe(1)
    expect(two.pending).toBe(0)

    const a = await sellerBalance(knex, "sel_a", "php")
    // 6,000 gross − 600 commission − 3,000 refund + 300 commission released.
    expect(a.available_minor).toBe(270000)
    const b = await sellerBalance(knex, "sel_b", "php")
    expect(b.available_minor).toBe(360000)   // untouched
  })
})

describe("a crash mid-post converges to the same economic state", () => {
  it("re-running every pending event any number of times lands identically", async () => {
    await inbox.record(knex, captureEvent())
    await inbox.record(knex, refundEvent("ref_1", 1000))

    await postPending(knex, loader)
    await postPending(knex, loader)
    const settled = await sellerBalance(knex, "sel_a", "php")

    // Simulate a crash that lost the POSTED marks but not the ledger.
    await client.query(`UPDATE ubid_payment_event SET status='PENDING', posted_at=NULL`)
    await postPending(knex, loader)
    await postPending(knex, loader)
    await postPending(knex, loader)

    const after = await sellerBalance(knex, "sel_a", "php")
    expect(after.available_minor).toBe(settled.available_minor)
    expect((await reconcileOrderGroup(knex, "ordgrp_1")).difference_minor).toBe(0)
  })

  it("a FAILED post is never marked POSTED, and carries no posted_at", async () => {
    // The dangerous shape is not a failure — it is a failure recorded as a
    // success. A POSTED event is never swept again, so money that failed to
    // post would be dropped silently and for good.
    const { row } = await inbox.record(knex, captureEvent())
    const outcome = await postEvent(knex, row!, noOrders)
    expect(outcome.status).toBe("PENDING")

    const { rows } = await client.query(
      `SELECT status, posted_at, attempts, last_error FROM ubid_payment_event WHERE id = $1`,
      [row!.id]
    )
    expect(rows[0].status).toBe("PENDING")
    expect(rows[0].posted_at).toBeNull()
    expect(rows[0].attempts).toBe(1)
    expect(rows[0].last_error).toBeTruthy()
  })

  it("a REFUSED post is never marked POSTED either", async () => {
    const { row } = await inbox.record(knex, {
      ...captureEvent("evt_unsigned_2"), signature_verified: false,
    })
    await postEvent(knex, row!, loader)
    const { rows } = await client.query(
      `SELECT status, posted_at FROM ubid_payment_event WHERE id = $1`, [row!.id]
    )
    expect(rows[0].status).toBe("REFUSED")
    expect(rows[0].posted_at).toBeNull()
  })

  it("a capture whose orders are not visible yet stays PENDING and writes nothing", async () => {
    const { row } = await inbox.record(knex, captureEvent())
    const outcome = await postEvent(knex, row!, noOrders)

    expect(outcome.status).toBe("PENDING")
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM ubid_ledger_entry`)
    expect(rows[0].n).toBe(0)
  })
})

describe("unpostable and meaningless events", () => {
  it("IGNORES an event with no money meaning", async () => {
    const { row } = await inbox.record(knex, {
      ...captureEvent("evt_noise"), event_type: "customer.updated",
    })
    const outcome = await postEvent(knex, row!, loader)
    expect(outcome.status).toBe("IGNORED")
  })

  it("REFUSES an unverified event terminally rather than retrying it forever", async () => {
    const { row } = await inbox.record(knex, {
      ...captureEvent("evt_unsigned"), signature_verified: false,
    })
    const outcome = await postEvent(knex, row!, loader)
    expect(outcome.status).toBe("REFUSED")
  })

  it("REFUSES a refund that names no seller — it cannot be attributed", async () => {
    const { row } = await inbox.record(knex, {
      provider: "xendit", provider_event_id: "ref_orphan",
      event_type: "refund.succeeded",
      payload: { id: "ref_orphan", amount: 100, currency: "PHP" },
      signature_verified: true,
    })
    const outcome = await postEvent(knex, row!, loader)
    expect(outcome.status).toBe("REFUSED")
    expect(outcome.reason).toMatch(/cannot be attributed/)
  })
})

describe("reconciliation reports in both directions", () => {
  it("balances when the provider and the ledger agree", async () => {
    const { row } = await inbox.record(knex, captureEvent())
    await postEvent(knex, row!, loader)

    const report = await reconcileCaptures(
      knex, [{ reference_id: "cap_x1", currency_code: "php", amount: "10000" }], toMinor)
    expect(report.balanced).toBe(true)
    expect(report.matched).toBe(1)
  })

  it("DETECTS a capture the provider has and the ledger does not", async () => {
    const report = await reconcileCaptures(
      knex, [{ reference_id: "cap_lost", currency_code: "php", amount: "10000" }], toMinor)
    expect(report.balanced).toBe(false)
    expect(report.discrepancies).toEqual([
      { kind: "MISSING_IN_LEDGER", reference_id: "cap_lost", provider_minor: 1000000 },
    ])
  })

  it("DETECTS a posting the provider has no record of", async () => {
    const { row } = await inbox.record(knex, captureEvent())
    await postEvent(knex, row!, loader)

    const report = await reconcileCaptures(knex, [], toMinor)
    expect(report.balanced).toBe(false)
    expect(report.discrepancies[0].kind).toBe("MISSING_AT_PROVIDER")
  })

  it("DETECTS an amount that differs by a single centavo", async () => {
    const { row } = await inbox.record(knex, captureEvent())
    await postEvent(knex, row!, loader)

    const report = await reconcileCaptures(
      knex, [{ reference_id: "cap_x1", currency_code: "php", amount: "10000.01" }], toMinor)
    expect(report.balanced).toBe(false)
    expect(report.discrepancies[0]).toEqual({
      kind: "AMOUNT_MISMATCH", reference_id: "cap_x1",
      provider_minor: 1000001, ledger_minor: 1000000,
    })
  })
})
