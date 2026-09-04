/**
 * Seller payment/payout eligibility, against a real PostgreSQL.
 *
 * Every test that expects a denial asserts on the DENIAL. Checking that a
 * balance looks unchanged proves nothing about whether the request was refused.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import {
  EligibilityError,
  applyProviderEvent,
  assertPayoutEligible,
  eligibility,
  getAccount,
  startOnboarding,
} from "../eligibility"
import { requestEligiblePayout } from "../payout-gate"
import { recordCapture } from "../../ubid-ledger/service"
import { allocate } from "../../ubid-ledger/allocation"
import { sellerBalance } from "../../ubid-ledger/repo"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_elig_test_${Date.now()}`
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
    const text = sql.replace(/(?<!:):(\w+)/g, (_m, n) => {
      names.push(n)
      return `$${names.length}`
    })
    const res = await client.query(text, names.map((n) => binds[n]))
    return { rows: res.rows }
  },
}

const verifiedEvent = (over: Record<string, unknown> = {}) => ({
  seller_id: "sel_a",
  provider: "xendit",
  event_id: "evt_1",
  event_at: "2026-09-04T00:00:00Z",
  update: {
    provider_account_id: "xen_acc_1",
    onboarding_state: "COMPLETED" as const,
    kyc_state: "VERIFIED" as const,
    payments_enabled: true,
    payouts_enabled: true,
  },
  ...over,
})

const fundSeller = async () => {
  await recordCapture(
    knex,
    allocate({
      order_group_id: "ordgrp_1", payment_id: "pay_1", currency_code: "php",
      payment_amount: "6000",
      orders: [{ id: "order_a", currency_code: "php", seller_id: "sel_a",
        items: [{ id: "item_a", subtotal: "6000" }], shipping_methods: [] }],
      commission_lines: [{ item_id: "item_a", amount: "600" }],
    }),
    "cap_1"
  )
}

beforeAll(async () => {
  const a = conn("postgres"); await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`); await a.end()
  client = conn(DB); await client.connect()
  for (const f of [
    "2026-09-04-ubid-ledger.sql",
    "2026-09-04-ubid-payout-hold.sql",
    "2026-09-04-ubid-payment-event.sql",
    "2026-09-04-ubid-seller-provider-account.sql",
  ]) {
    await client.query(fs.readFileSync(path.join(MIGRATIONS, f), "utf8"))
  }
}, 60000)

afterAll(async () => {
  if (client) await client.end()
  const a = conn("postgres"); await a.connect()
  await a.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`); await a.end()
}, 60000)

beforeEach(async () => {
  await client.query(`TRUNCATE ubid_seller_provider_account`)
  await client.query(`TRUNCATE ubid_ledger_entry`)
})

describe("uBid status and provider status are separate facts", () => {
  it("an UNONBOARDED seller is not payout-ready, and says why", async () => {
    const e = await eligibility(knex, "sel_never", "xendit")
    expect(e.payout_ready).toBe(false)
    expect(e.reason).toMatch(/has not begun onboarding/)
  })

  it("starting onboarding grants NOTHING", async () => {
    await startOnboarding(knex, { seller_id: "sel_a", provider: "xendit" })
    const e = await eligibility(knex, "sel_a", "xendit")
    expect(e.payout_ready).toBe(false)
    expect(e.reason).toMatch(/onboarding is IN_PROGRESS/)
  })

  it("INCOMPLETE KYC cannot silently become eligible", async () => {
    await startOnboarding(knex, { seller_id: "sel_a", provider: "xendit" })
    await applyProviderEvent(knex, verifiedEvent({
      update: {
        provider_account_id: "xen_acc_1",
        onboarding_state: "COMPLETED" as const,
        kyc_state: "PENDING" as const,
        payments_enabled: true,
      },
    }))
    const e = await eligibility(knex, "sel_a", "xendit")
    expect(e.payout_ready).toBe(false)
    expect(e.reason).toMatch(/KYC is PENDING/)
  })

  it("the DATABASE refuses payouts_enabled without completed, verified onboarding", async () => {
    await startOnboarding(knex, { seller_id: "sel_a", provider: "xendit" })
    await expect(
      client.query(
        `UPDATE ubid_seller_provider_account
            SET payouts_enabled = true, provider_account_id = 'x'
          WHERE seller_id = 'sel_a'`
      )
    ).rejects.toThrow()
  })

  it("a fully verified seller becomes payout-ready", async () => {
    await startOnboarding(knex, { seller_id: "sel_a", provider: "xendit" })
    await applyProviderEvent(knex, verifiedEvent())
    const e = await eligibility(knex, "sel_a", "xendit")
    expect(e.payout_ready).toBe(true)
    expect(e.provider_account_id).toBe("xen_acc_1")
  })
})

describe("refusals fail closed", () => {
  beforeEach(async () => {
    await startOnboarding(knex, { seller_id: "sel_a", provider: "xendit" })
    await applyProviderEvent(knex, verifiedEvent())
  })

  it("a RESTRICTED account loses both capabilities in the same write", async () => {
    await applyProviderEvent(knex, verifiedEvent({
      event_id: "evt_2", event_at: "2026-09-04T01:00:00Z",
      update: { kyc_state: "RESTRICTED" as const, restriction_reason: "documents expired" },
    }))
    const account = await getAccount(knex, "sel_a", "xendit")
    expect(account!.payouts_enabled).toBe(false)
    expect(account!.payments_enabled).toBe(false)

    const e = await eligibility(knex, "sel_a", "xendit")
    expect(e.payout_ready).toBe(false)
    expect(e.reason).toMatch(/restricted: documents expired/)
  })

  it("a REJECTED account is refused and explains itself", async () => {
    await applyProviderEvent(knex, verifiedEvent({
      event_id: "evt_3", event_at: "2026-09-04T01:00:00Z",
      update: { onboarding_state: "REJECTED" as const, rejection_reason: "failed verification" },
    }))
    const e = await eligibility(knex, "sel_a", "xendit")
    expect(e.payout_ready).toBe(false)
    expect(e.reason).toMatch(/rejected: failed verification/)
  })

  it("REFUSES a provider account id that does not match the one on file", async () => {
    await expect(
      applyProviderEvent(knex, verifiedEvent({
        event_id: "evt_4", event_at: "2026-09-04T01:00:00Z",
        update: { provider_account_id: "xen_SOMEONE_ELSE" },
      }))
    ).rejects.toThrow(/Provider account mismatch/)
  })

  it("REFUSES status events for a seller who never started onboarding", async () => {
    await expect(
      applyProviderEvent(knex, verifiedEvent({ seller_id: "sel_ghost" }))
    ).rejects.toThrow(EligibilityError)
  })
})

describe("stale and duplicate provider events", () => {
  beforeEach(async () => {
    await startOnboarding(knex, { seller_id: "sel_a", provider: "xendit" })
    await applyProviderEvent(knex, verifiedEvent())
    await applyProviderEvent(knex, verifiedEvent({
      event_id: "evt_restrict", event_at: "2026-09-04T02:00:00Z",
      update: { kyc_state: "RESTRICTED" as const, restriction_reason: "under review" },
    }))
  })

  it("a STALE replay cannot resurrect eligibility", async () => {
    // The original "verified" event, redelivered after the restriction.
    const result = await applyProviderEvent(knex, verifiedEvent({ event_id: "evt_old" }))
    expect(result.applied).toBe(false)
    expect(result.reason).toBe("stale event")

    const e = await eligibility(knex, "sel_a", "xendit")
    expect(e.payout_ready).toBe(false)
  })

  it("a DUPLICATE event id is a no-op", async () => {
    const result = await applyProviderEvent(knex, verifiedEvent({
      event_id: "evt_restrict", event_at: "2026-09-04T02:00:00Z",
      update: { kyc_state: "VERIFIED" as const },
    }))
    expect(result.applied).toBe(false)
    expect(result.reason).toBe("duplicate event")
    expect((await eligibility(knex, "sel_a", "xendit")).payout_ready).toBe(false)
  })
})

describe("the payout boundary", () => {
  it("REFUSES a payout for an ineligible seller, and places NO hold", async () => {
    await fundSeller()
    const before = await sellerBalance(knex, "sel_a", "php")
    expect(before.available_minor).toBe(540000)

    await expect(
      requestEligiblePayout(knex, {
        seller_id: "sel_a", provider: "xendit", currency_code: "php",
        amount_minor: 100000, payout_id: "pout_1",
      })
    ).rejects.toThrow(/not payout-ready with xendit/)

    // The refusal is the proof; the untouched balance is the consequence.
    const after = await sellerBalance(knex, "sel_a", "php")
    expect(after.available_minor).toBe(540000)
  })

  it("REFUSES payout for a restricted seller who was previously eligible", async () => {
    await fundSeller()
    await startOnboarding(knex, { seller_id: "sel_a", provider: "xendit" })
    await applyProviderEvent(knex, verifiedEvent())
    await applyProviderEvent(knex, verifiedEvent({
      event_id: "evt_r", event_at: "2026-09-05T00:00:00Z",
      update: { kyc_state: "RESTRICTED" as const, restriction_reason: "review" },
    }))

    await expect(
      requestEligiblePayout(knex, {
        seller_id: "sel_a", provider: "xendit", currency_code: "php",
        amount_minor: 100000, payout_id: "pout_2",
      })
    ).rejects.toThrow(/restricted: review/)
  })

  it("allows payout for an eligible seller and holds the balance", async () => {
    await fundSeller()
    await startOnboarding(knex, { seller_id: "sel_a", provider: "xendit" })
    await applyProviderEvent(knex, verifiedEvent())

    const result = await requestEligiblePayout(knex, {
      seller_id: "sel_a", provider: "xendit", currency_code: "php",
      amount_minor: 500000, payout_id: "pout_ok",
    })
    expect(result.provider_account_id).toBe("xen_acc_1")
    expect((await sellerBalance(knex, "sel_a", "php")).available_minor).toBe(40000)
  })

  it("eligibility does NOT imply funds — an eligible seller still cannot overdraw", async () => {
    await fundSeller()
    await startOnboarding(knex, { seller_id: "sel_a", provider: "xendit" })
    await applyProviderEvent(knex, verifiedEvent())

    await expect(
      requestEligiblePayout(knex, {
        seller_id: "sel_a", provider: "xendit", currency_code: "php",
        amount_minor: 540001, payout_id: "pout_over",
      })
    ).rejects.toThrow(/exceeds seller sel_a's available balance/)
  })

  it("one seller's eligibility grants another seller nothing", async () => {
    await startOnboarding(knex, { seller_id: "sel_a", provider: "xendit" })
    await applyProviderEvent(knex, verifiedEvent())

    const other = await eligibility(knex, "sel_b", "xendit")
    expect(other.payout_ready).toBe(false)
    await expect(assertPayoutEligible(knex, "sel_b", "xendit")).rejects.toThrow(
      /has not begun onboarding/
    )
  })

  it("eligibility is per provider — verified on one is nothing on another", async () => {
    await startOnboarding(knex, { seller_id: "sel_a", provider: "xendit" })
    await applyProviderEvent(knex, verifiedEvent())
    expect((await eligibility(knex, "sel_a", "paymongo")).payout_ready).toBe(false)
  })
})
