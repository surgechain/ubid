/**
 * ⛔⛔ NOT RUN. This file was written but NOT executed — the build host is
 * shared and was already loaded, so no test, build or Medusa boot was started
 * by the agent that wrote it. The supervisor runs it. Nothing below has ever
 * passed, and nothing below should be reported as passing until it has.
 *
 * ⛔ NOTHING IS SENT BY THIS SUITE. It exercises the DECISION layer only —
 * `claimDueAlerts` decides and claims; `deliverAlerts` is never called, no
 * notification sink is constructed, and no provider or credential is touched.
 * That split exists precisely so these rules can be proved against a real
 * database without a message leaving the building.
 *
 * Phase 3 · price-drop and back-in-stock alerts, against a real database.
 *
 * The claims under test are almost all negative — an unsubstantiated drop makes
 * no percentage claim, a BASELINE backs nothing, unknown stock is not stock, one
 * movement speaks once, a withdrawn buyer hears nothing, a flag that is off
 * produces nothing at all — and the two positive controls are there to prove
 * the silence is the rules working rather than the reader never working.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { effectivePriceFor } from "../../ubid-merchandising"
import { stockForOffer } from "../../ubid-engagement/scarcity"
import { backInStockAlertFor } from "../back-in-stock"
import { priceDropAlertFor } from "../price-drop"
import {
  AlertSubscriptionRejected,
  claimsForSubscription,
  setOptOut,
  subscribeBackInStock,
  subscribePriceDrop,
  subscriptionsForCustomer,
  cancelSubscription,
  isOptedOut,
} from "../repo"
import { claimDueAlerts, claimDueAlertsOfType } from "../run"
import { renderAlert } from "../message"
import type { AlertRecipient, BackInStockAlert, PriceDropAlert } from "../types"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_alerts_test_${Date.now()}`
let client: Client

const conn = (database: string) =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })

/** The same named-bind shim the rest of the uBid DB suites use. */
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

/** Only the columns these reads touch, of the real Medusa/Mercur tables. */
const SCHEMA = `
  CREATE TABLE price (
    id text PRIMARY KEY,
    title text,
    price_set_id text,
    currency_code text NOT NULL,
    amount numeric,
    raw_amount jsonb,
    min_quantity numeric,
    max_quantity numeric,
    rules_count integer DEFAULT 0,
    price_list_id text,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now(),
    deleted_at timestamptz
  );
  CREATE TABLE price_rule (
    id text PRIMARY KEY,
    price_id text NOT NULL,
    attribute text NOT NULL,
    value text NOT NULL,
    operator text DEFAULT 'eq',
    priority integer DEFAULT 0,
    deleted_at timestamptz
  );
  CREATE TABLE price_list (
    id text PRIMARY KEY,
    title text,
    description text,
    type text DEFAULT 'sale',
    status text NOT NULL DEFAULT 'draft',
    starts_at timestamptz,
    ends_at timestamptz,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now(),
    deleted_at timestamptz
  );
  CREATE TABLE price_list_rule (
    id text PRIMARY KEY,
    price_list_id text NOT NULL,
    deleted_at timestamptz
  );
  CREATE TABLE seller (
    id text PRIMARY KEY,
    name text,
    status text NOT NULL DEFAULT 'open',
    closed_from timestamptz,
    closed_to timestamptz,
    deleted_at timestamptz
  );
  CREATE TABLE product (
    id text PRIMARY KEY,
    title text,
    deleted_at timestamptz
  );
  CREATE TABLE offer (
    id text PRIMARY KEY,
    seller_id text NOT NULL,
    product_id text,
    variant_id text,
    sku text,
    deleted_at timestamptz
  );
  CREATE TABLE customer (
    id text PRIMARY KEY,
    email text,
    deleted_at timestamptz
  );
  CREATE TABLE offer_inventory_item (
    id text PRIMARY KEY,
    offer_id text NOT NULL,
    inventory_item_id text NOT NULL,
    deleted_at timestamptz
  );
  CREATE TABLE inventory_level (
    id text PRIMARY KEY,
    inventory_item_id text NOT NULL,
    stocked_quantity numeric NOT NULL DEFAULT 0,
    reserved_quantity numeric NOT NULL DEFAULT 0,
    deleted_at timestamptz
  );`

const CURRENCY = "php"
const SET = "pset_alerts"
const SELLER = "sel_alerts"
const BUYER = "cus_alerts"
const BUYER_EMAIL = "buyer@example.test"

let seq = 0
const id = (prefix: string) => `${prefix}_${++seq}`

const seedActors = async () => {
  await client.query(
    `INSERT INTO seller (id, name, status) VALUES ($1, 'A Seller', 'open')`,
    [SELLER]
  )
  await client.query(`INSERT INTO customer (id, email) VALUES ($1, $2)`, [BUYER, BUYER_EMAIL])
}

/** A real offer, attached to a real product with a real title. */
const anOffer = async (title = "A watched thing"): Promise<string> => {
  const product_id = id("prod")
  const offer_id = id("offer")
  await client.query(`INSERT INTO product (id, title) VALUES ($1, $2)`, [product_id, title])
  await client.query(
    `INSERT INTO offer (id, seller_id, product_id, variant_id) VALUES ($1, $2, $3, $4)`,
    [offer_id, SELLER, product_id, id("variant")]
  )
  return offer_id
}

/** A base price for an offer, recorded by the C-12 trigger like any other. */
const basePrice = async (offer_id: string, major: number): Promise<string> => {
  const price_id = id("price")
  await client.query(
    `INSERT INTO price (id, price_set_id, currency_code, amount, rules_count)
     VALUES ($1, $2, $3, $4, 1)`,
    [price_id, SET, CURRENCY, major]
  )
  await client.query(
    `INSERT INTO price_rule (id, price_id, attribute, value) VALUES ($1, $2, 'offer_id', $3)`,
    [id("prule"), price_id, offer_id]
  )
  return price_id
}

/** A live, public, rule-free sale list — the shape `effectivePriceFor` accepts. */
const livePromo = async (offer_id: string, major: number): Promise<string> => {
  const list_id = id("plist")
  const price_id = id("price")
  await client.query(
    `INSERT INTO price_list (id, status, starts_at, ends_at)
     VALUES ($1, 'active', now() - interval '1 hour', now() + interval '1 day')`,
    [list_id]
  )
  await client.query(
    `INSERT INTO price (id, price_set_id, currency_code, amount, rules_count, price_list_id)
     VALUES ($1, $2, $3, $4, 1, $5)`,
    [price_id, SET, CURRENCY, major, list_id]
  )
  await client.query(
    `INSERT INTO price_rule (id, price_id, attribute, value) VALUES ($1, $2, 'offer_id', $3)`,
    [id("prule"), price_id, offer_id]
  )
  return price_id
}

const withoutRecorder = async (fn: () => Promise<void>) => {
  await client.query(`ALTER TABLE price DISABLE TRIGGER ubid_price_recorder_ins`)
  await client.query(`ALTER TABLE price DISABLE TRIGGER ubid_price_recorder_upd`)
  try {
    await fn()
  } finally {
    await client.query(`ALTER TABLE price ENABLE TRIGGER ubid_price_recorder_ins`)
    await client.query(`ALTER TABLE price ENABLE TRIGGER ubid_price_recorder_upd`)
  }
}

/** A BASELINE row: where recording began, and never a "was". */
const baselineRow = (price_id: string, minor: number) =>
  client.query(
    `INSERT INTO ubid_price_history
       (price_id, price_set_id, currency_code, amount_minor, change_type, observed_at)
     VALUES ($1, $2, $3, $4, 'BASELINE', now() - interval '10 days')`,
    [price_id, SET, CURRENCY, minor]
  )

const stock = async (offer_id: string, stocked: number, reserved = 0) => {
  const item = id("iitem")
  await client.query(
    `INSERT INTO offer_inventory_item (id, offer_id, inventory_item_id) VALUES ($1, $2, $3)`,
    [id("oii"), offer_id, item]
  )
  await client.query(
    `INSERT INTO inventory_level (id, inventory_item_id, stocked_quantity, reserved_quantity)
     VALUES ($1, $2, $3, $4)`,
    [id("ilevel"), item, stocked, reserved]
  )
  return item
}

const setStock = (inventory_item_id: string, stocked: number) =>
  client.query(`UPDATE inventory_level SET stocked_quantity = $2 WHERE inventory_item_id = $1`, [
    inventory_item_id,
    stocked,
  ])

/** Make stock UNKNOWN: no inventory rows at all for the offer. */
const forgetStock = (offer_id: string) =>
  client.query(`DELETE FROM offer_inventory_item WHERE offer_id = $1`, [offer_id])

const enableFlag = (key: string, config: Record<string, unknown> = {}) =>
  client.query(
    `UPDATE ubid_engagement_flag SET enabled = true, config = COALESCE(config, '{}'::jsonb) || $2::jsonb
      WHERE key = $1`,
    [key, JSON.stringify(config)]
  )

/** Subscribe the way the route does: the SERVER resolves the anchor price. */
const watchPriceDrop = async (offer_id: string, customer_id = BUYER) => {
  const effective = await effectivePriceFor(knex, offer_id, CURRENCY)
  return subscribePriceDrop(knex, {
    customer_id,
    offer_id,
    currency_code: CURRENCY,
    subscribed_price_minor: effective ? effective.amount_minor : 0,
  })
}

/** Subscribe the way the route does: the SERVER reads the stock level. */
const watchBackInStock = async (offer_id: string, customer_id = BUYER) =>
  subscribeBackInStock(
    knex,
    { customer_id, offer_id, currency_code: CURRENCY },
    await stockForOffer(knex, offer_id)
  )

/** The shape `priceDropAlertFor` / `backInStockAlertFor` take directly. */
const recipientFor = async (subscription_id: string): Promise<AlertRecipient> => {
  const { rows } = await client.query(
    `SELECT s.*, c.email, p.title
       FROM ubid_alert_subscription s
       LEFT JOIN customer c ON c.id = s.customer_id
       LEFT JOIN offer o ON o.id = s.offer_id
       LEFT JOIN product p ON p.id = o.product_id
      WHERE s.id = $1`,
    [subscription_id]
  )
  const row = rows[0]
  return {
    id: row.id,
    customer_id: row.customer_id,
    alert_type: row.alert_type,
    offer_id: row.offer_id,
    variant_id: row.variant_id,
    currency_code: row.currency_code,
    subscribed_price_minor:
      row.subscribed_price_minor === null ? null : Number(row.subscribed_price_minor),
    stock_state: row.stock_state,
    stock_state_at: row.stock_state_at,
    created_at: row.created_at,
    cancelled_at: row.cancelled_at,
    email: row.email,
    title: row.title,
  }
}

const stateOf = async (subscription_id: string) => {
  const { rows } = await client.query(
    `SELECT stock_state, stock_state_at FROM ubid_alert_subscription WHERE id = $1`,
    [subscription_id]
  )
  return rows[0]
}

beforeAll(async () => {
  const a = conn("postgres")
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()
  client = conn(DB)
  await client.connect()
  await client.query(SCHEMA)
  // The C-12 recorder installs triggers on `price`, so that table exists first.
  for (const file of [
    "2026-09-04-ubid-price-history.sql",
    "2026-12-25-ubid-engagement.sql",
    "2026-12-25-ubid-alerts.sql",
  ]) {
    await client.query(fs.readFileSync(path.join(MIGRATIONS, file), "utf8"))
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
  await client.query(`TRUNCATE ubid_alert_notification, ubid_alert_subscription`)
  await client.query(`TRUNCATE ubid_alert_preference`)
  await client.query(`TRUNCATE price, price_rule, price_list, price_list_rule,
    offer, product, seller, customer, offer_inventory_item, inventory_level`)
  await client.query(`ALTER TABLE ubid_price_history DISABLE TRIGGER ubid_ph_no_delete`)
  await client.query(`DELETE FROM ubid_price_history`)
  await client.query(`ALTER TABLE ubid_price_history ENABLE TRIGGER ubid_ph_no_delete`)
  await client.query(`UPDATE ubid_engagement_flag SET enabled = false`)
  await seedActors()
})

// ───────────────────────────────────────────────────────────────────────────
describe("🔒 the flags decide whether either surface exists", () => {
  it("🔑 a flagged-off price-drop alert produces nothing, however real the drop", async () => {
    const offer = await anOffer()
    await basePrice(offer, 2000)
    const sub = await watchPriceDrop(offer)
    await livePromo(offer, 1500)

    const result = await claimDueAlertsOfType(knex, "PRICE_DROP")
    expect(result.claimed).toEqual([])
    // Not even recorded as skipped: a disabled surface is not a quiet one, it
    // is absent, and no row was read to decide that.
    expect(result.skipped).toEqual([])
    expect(await claimsForSubscription(knex, sub.id)).toEqual([])
  })

  it("🔑 a flagged-off back-in-stock alert produces nothing, however real the restock", async () => {
    const offer = await anOffer()
    const item = await stock(offer, 0)
    const sub = await watchBackInStock(offer)
    await setStock(item, 9)

    const result = await claimDueAlertsOfType(knex, "BACK_IN_STOCK")
    expect(result.claimed).toEqual([])
    expect(await claimsForSubscription(knex, sub.id)).toEqual([])
  })

  it("each flag is independent — one on does not switch the other on", async () => {
    await enableFlag("price_drop_alerts")
    const priced = await anOffer()
    await basePrice(priced, 2000)
    await watchPriceDrop(priced)
    await livePromo(priced, 1500)

    const stocked = await anOffer()
    const item = await stock(stocked, 0)
    await watchBackInStock(stocked)
    await setStock(item, 4)

    const { claimed } = await claimDueAlerts(knex)
    expect(claimed.map((a) => a.alert_type)).toEqual(["PRICE_DROP"])
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("🔒 a price-drop claim goes through C-12's substantiated-discount guard", () => {
  beforeEach(() => enableFlag("price_drop_alerts"))

  it("✅ POSITIVE CONTROL: a genuine substantiated drop produces exactly ONE alert, with the GUARD's numbers", async () => {
    const offer = await anOffer("A real bargain")
    await basePrice(offer, 2000)
    const sub = await watchPriceDrop(offer)
    expect(sub.subscribed_price_minor).toBe(200000)

    await livePromo(offer, 1500)

    const { claimed, skipped } = await claimDueAlertsOfType(knex, "PRICE_DROP")
    expect(claimed).toHaveLength(1)
    expect(skipped).toEqual([])

    const alert = claimed[0] as PriceDropAlert
    expect(alert.alert_type).toBe("PRICE_DROP")
    expect(alert.now_minor).toBe(150000)
    // The reference is the lowest prior OBSERVED price above the current one —
    // the guard's number, never the subscription's anchor.
    expect(alert.was_minor).toBe(200000)
    expect(alert.discount_pct).toBe(25)
    expect(alert.to).toBe(BUYER_EMAIL)
    expect(alert.unsubstantiated_reason).toBeUndefined()

    const claims = await claimsForSubscription(knex, sub.id)
    expect(claims).toHaveLength(1)
    expect(Number(claims[0].was_minor)).toBe(200000)
    expect(Number(claims[0].now_minor)).toBe(150000)
    expect(Number(claims[0].discount_pct)).toBe(25)

    // And the message actually carries the claim.
    const message = renderAlert(alert)
    expect(message.subject).toContain("25% off")
    expect(message.html).toContain("down 25% from")
  })

  it("🔑 an UNSUBSTANTIATED drop makes NO percentage claim — no history at all", async () => {
    const offer = await anOffer("No history here")
    let price_id = ""
    await withoutRecorder(async () => {
      price_id = await basePrice(offer, 3000)
    })
    const sub = await watchPriceDrop(offer)
    await withoutRecorder(async () => {
      await livePromo(offer, 2000)
    })

    const { claimed } = await claimDueAlertsOfType(knex, "PRICE_DROP")
    expect(claimed).toHaveLength(1)
    const alert = claimed[0] as PriceDropAlert

    // The price really did fall, and that much may be said.
    expect(alert.now_minor).toBe(200000)
    // The percentage and the "was" may not.
    expect(alert.was_minor).toBeUndefined()
    expect(alert.discount_pct).toBeUndefined()
    expect(alert.unsubstantiated_reason).toMatch(/no price recorded/i)

    const claims = await claimsForSubscription(knex, sub.id)
    expect(claims).toHaveLength(1)
    expect(claims[0].was_minor).toBeNull()
    expect(claims[0].discount_pct).toBeNull()

    // ⛔ The message says the price changed and what it is now. No reference
    // price, no percentage, and no vaguer wording standing in for one.
    const message = renderAlert(alert)
    expect(message.subject).toMatch(/^Price change:/)
    expect(message.subject).not.toMatch(/%/)
    expect(message.html).not.toMatch(/down \d+% from/)
    expect(message.html).not.toMatch(/\bwas\b/i)
    expect(price_id).not.toBe("")
  })

  it("🔑 a BASELINE never backs a 'was' — the drop is real and still carries no percentage", async () => {
    const offer = await anOffer("Baseline only")
    let price_id = ""
    await withoutRecorder(async () => {
      price_id = await basePrice(offer, 3000)
    })
    await baselineRow(price_id, 300000)
    const sub = await watchPriceDrop(offer)
    await withoutRecorder(async () => {
      await livePromo(offer, 2000)
    })

    const { claimed } = await claimDueAlertsOfType(knex, "PRICE_DROP")
    expect(claimed).toHaveLength(1)
    const alert = claimed[0] as PriceDropAlert
    expect(alert.now_minor).toBe(200000)
    expect(alert.was_minor).toBeUndefined()
    expect(alert.discount_pct).toBeUndefined()
    expect(alert.unsubstantiated_reason).toMatch(/BASELINE/)

    const claims = await claimsForSubscription(knex, sub.id)
    expect(claims[0].was_minor).toBeNull()
    expect(renderAlert(alert).subject).not.toMatch(/%/)
    expect(renderAlert(alert).html).not.toMatch(/down \d+% from/)
  })

  it("🔑 a cut too small to round to 1% is not a claim, and `discount_pct <= 0` is refused", async () => {
    const offer = await anOffer("A trivial cut")
    await basePrice(offer, 2000)
    const sub = await watchPriceDrop(offer)
    // 200000 → 199999 is a real fall of one centavo. It rounds to 0%.
    await livePromo(offer, 1999.99)

    const { claimed } = await claimDueAlertsOfType(knex, "PRICE_DROP")
    expect(claimed).toHaveLength(1)
    const alert = claimed[0] as PriceDropAlert
    expect(alert.now_minor).toBe(199999)
    expect(alert.discount_pct).toBeUndefined()
    expect(alert.was_minor).toBeUndefined()
    expect((await claimsForSubscription(knex, sub.id))[0].discount_pct).toBeNull()
  })

  it("a price that did NOT fall says nothing — a rise is not this alert's business", async () => {
    const offer = await anOffer()
    await basePrice(offer, 2000)
    const sub = await watchPriceDrop(offer)
    await client.query(`UPDATE price SET amount = 2500 WHERE price_list_id IS NULL`)

    const { claimed, skipped } = await claimDueAlertsOfType(knex, "PRICE_DROP")
    expect(claimed).toEqual([])
    expect(skipped.map((s) => s.reason)).toEqual(["no_change"])
    expect(await claimsForSubscription(knex, sub.id)).toEqual([])
  })

  it("an unresolvable price says nothing rather than guessing", async () => {
    const offer = await anOffer()
    await basePrice(offer, 2000)
    const sub = await watchPriceDrop(offer)
    // Every price for the offer withdrawn: there is no "now" to announce.
    await client.query(`UPDATE price SET deleted_at = now()`)

    const { claimed, skipped } = await claimDueAlertsOfType(knex, "PRICE_DROP")
    expect(claimed).toEqual([])
    expect(skipped.map((s) => s.reason)).toEqual(["price_unresolvable"])
    expect(await claimsForSubscription(knex, sub.id)).toEqual([])
  })

  it("🔒 the DATABASE refuses a stored claim whose percentage is not positive", async () => {
    const offer = await anOffer()
    await basePrice(offer, 2000)
    const sub = await watchPriceDrop(offer)
    await expect(
      client.query(
        `INSERT INTO ubid_alert_notification
           (dedupe_key, subscription_id, customer_id, alert_type, offer_id,
            currency_code, was_minor, now_minor, discount_pct)
         VALUES ('forged', $1, $2, 'PRICE_DROP', $3, 'php', 200000, 200000, 0)`,
        [sub.id, BUYER, offer]
      )
    ).rejects.toThrow(/ubid_an_claim_ck/)
  })

  it("🔒 the DATABASE refuses a 'was' with no percentage beside it", async () => {
    const offer = await anOffer()
    await basePrice(offer, 2000)
    const sub = await watchPriceDrop(offer)
    await expect(
      client.query(
        `INSERT INTO ubid_alert_notification
           (dedupe_key, subscription_id, customer_id, alert_type, offer_id,
            currency_code, was_minor, now_minor)
         VALUES ('forged2', $1, $2, 'PRICE_DROP', $3, 'php', 300000, 200000)`,
        [sub.id, BUYER, offer]
      )
    ).rejects.toThrow(/ubid_an_claim_ck/)
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("🔒 back in stock means REAL, KNOWN, positive inventory", () => {
  beforeEach(() => enableFlag("back_in_stock_alerts"))

  it("✅ POSITIVE CONTROL: a genuine restock produces exactly ONE alert", async () => {
    const offer = await anOffer("Sold out, then not")
    const item = await stock(offer, 0)
    const sub = await watchBackInStock(offer)
    expect(sub.stock_state).toBe("OUT")

    await setStock(item, 7)

    const { claimed, skipped } = await claimDueAlertsOfType(knex, "BACK_IN_STOCK")
    expect(claimed).toHaveLength(1)
    expect(skipped).toEqual([])

    const alert = claimed[0] as BackInStockAlert
    expect(alert.alert_type).toBe("BACK_IN_STOCK")
    expect(alert.stock_available).toBe(7)
    expect(alert.to).toBe(BUYER_EMAIL)

    const claims = await claimsForSubscription(knex, sub.id)
    expect(claims).toHaveLength(1)
    expect(Number(claims[0].stock_available)).toBe(7)
    expect((await stateOf(sub.id)).stock_state).toBe("IN")
    expect(renderAlert(alert).html).toContain("7 available")
  })

  it("🔑 UNKNOWN stock does not fire, and does not erase the knowledge that it was out", async () => {
    const offer = await anOffer()
    await stock(offer, 0)
    const sub = await watchBackInStock(offer)

    // Every inventory row gone: `stockForOffer` returns null, which is
    // unknown, which is not "available again" — and is not "in stock" either.
    await forgetStock(offer)

    const { claimed, skipped } = await claimDueAlertsOfType(knex, "BACK_IN_STOCK")
    expect(claimed).toEqual([])
    expect(skipped.map((s) => s.reason)).toEqual(["stock_unknown"])
    expect(await claimsForSubscription(knex, sub.id)).toEqual([])
    // The watch still remembers it was out, so a later real restock still counts.
    expect((await stateOf(sub.id)).stock_state).toBe("OUT")

    const item = await stock(offer, 3)
    const second = await claimDueAlertsOfType(knex, "BACK_IN_STOCK")
    expect(second.claimed).toHaveLength(1)
    expect((second.claimed[0] as BackInStockAlert).stock_available).toBe(3)
    expect(item).not.toBe("")
  })

  it("🔑 reserved units are not available units — zero sellable is still out of stock", async () => {
    const offer = await anOffer()
    const item = await stock(offer, 0)
    const sub = await watchBackInStock(offer)
    // Five arrived and all five are already reserved against open orders.
    await client.query(
      `UPDATE inventory_level SET stocked_quantity = 5, reserved_quantity = 5
        WHERE inventory_item_id = $1`,
      [item]
    )

    const { claimed, skipped } = await claimDueAlertsOfType(knex, "BACK_IN_STOCK")
    expect(claimed).toEqual([])
    expect(skipped.map((s) => s.reason)).toEqual(["no_change"])
    expect((await stateOf(sub.id)).stock_state).toBe("OUT")
  })

  it("⛔ an offer that is NOT out of stock cannot be watched at all", async () => {
    const offer = await anOffer()
    await stock(offer, 12)
    await expect(watchBackInStock(offer)).rejects.toThrow(AlertSubscriptionRejected)
    await expect(watchBackInStock(offer)).rejects.toThrow(/12 available/)
  })

  it("⛔ an offer whose stock is UNKNOWN cannot be watched either", async () => {
    const offer = await anOffer()
    await expect(watchBackInStock(offer)).rejects.toThrow(/cannot be established/)
  })

  it("the decision function alone refuses an unknown reading", async () => {
    const offer = await anOffer()
    await stock(offer, 0)
    const sub = await watchBackInStock(offer)
    await forgetStock(offer)
    const decision = await backInStockAlertFor(knex, await recipientFor(sub.id))
    expect(decision.alert).toBeNull()
    expect(decision.reason).toBe("stock_unknown")
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("🔒 one movement notifies a buyer exactly once", () => {
  it("🔑 the same price movement does not notify twice, however often the run repeats", async () => {
    await enableFlag("price_drop_alerts")
    const offer = await anOffer()
    await basePrice(offer, 2000)
    const sub = await watchPriceDrop(offer)
    await livePromo(offer, 1500)

    const first = await claimDueAlertsOfType(knex, "PRICE_DROP")
    expect(first.claimed).toHaveLength(1)

    const second = await claimDueAlertsOfType(knex, "PRICE_DROP")
    expect(second.claimed).toEqual([])
    expect(second.skipped.map((s) => s.reason)).toEqual(["already_notified"])

    const third = await claimDueAlertsOfType(knex, "PRICE_DROP")
    expect(third.claimed).toEqual([])

    expect(await claimsForSubscription(knex, sub.id)).toHaveLength(1)
  })

  it("a FURTHER drop is a different movement and is allowed to speak", async () => {
    await enableFlag("price_drop_alerts")
    const offer = await anOffer()
    await basePrice(offer, 2000)
    const sub = await watchPriceDrop(offer)
    await livePromo(offer, 1500)
    expect((await claimDueAlertsOfType(knex, "PRICE_DROP")).claimed).toHaveLength(1)

    await client.query(`UPDATE price SET amount = 1200 WHERE price_list_id IS NOT NULL`)
    const again = await claimDueAlertsOfType(knex, "PRICE_DROP")
    expect(again.claimed).toHaveLength(1)
    expect((again.claimed[0] as PriceDropAlert).now_minor).toBe(120000)

    expect(await claimsForSubscription(knex, sub.id)).toHaveLength(2)
  })

  it("🔑 the same restock does not notify twice", async () => {
    await enableFlag("back_in_stock_alerts")
    const offer = await anOffer()
    const item = await stock(offer, 0)
    const sub = await watchBackInStock(offer)
    await setStock(item, 5)

    expect((await claimDueAlertsOfType(knex, "BACK_IN_STOCK")).claimed).toHaveLength(1)

    const second = await claimDueAlertsOfType(knex, "BACK_IN_STOCK")
    expect(second.claimed).toEqual([])
    expect(second.skipped.map((s) => s.reason)).toEqual(["already_notified"])

    // A level that merely changes while staying positive is the same restock.
    await setStock(item, 4)
    expect((await claimDueAlertsOfType(knex, "BACK_IN_STOCK")).claimed).toEqual([])

    expect(await claimsForSubscription(knex, sub.id)).toHaveLength(1)
  })

  it("selling out and coming back IS a new movement", async () => {
    await enableFlag("back_in_stock_alerts")
    const offer = await anOffer()
    const item = await stock(offer, 0)
    const sub = await watchBackInStock(offer)

    await setStock(item, 5)
    expect((await claimDueAlertsOfType(knex, "BACK_IN_STOCK")).claimed).toHaveLength(1)

    await setStock(item, 0)
    expect((await claimDueAlertsOfType(knex, "BACK_IN_STOCK")).claimed).toEqual([])
    expect((await stateOf(sub.id)).stock_state).toBe("OUT")

    await setStock(item, 2)
    expect((await claimDueAlertsOfType(knex, "BACK_IN_STOCK")).claimed).toHaveLength(1)

    expect(await claimsForSubscription(knex, sub.id)).toHaveLength(2)
  })

  it("🔒 the dedupe is a DATABASE constraint, not an application check", async () => {
    await enableFlag("price_drop_alerts")
    const offer = await anOffer()
    await basePrice(offer, 2000)
    const sub = await watchPriceDrop(offer)
    await livePromo(offer, 1500)
    const { claimed } = await claimDueAlertsOfType(knex, "PRICE_DROP")

    await expect(
      client.query(
        `INSERT INTO ubid_alert_notification
           (dedupe_key, subscription_id, customer_id, alert_type, offer_id,
            currency_code, now_minor)
         VALUES ($1, $2, $3, 'PRICE_DROP', $4, 'php', 150000)`,
        [claimed[0].dedupe_key, sub.id, BUYER, offer]
      )
    ).rejects.toThrow(/duplicate key|unique/i)
  })

  it("🔒 a claim cannot be edited or erased once written", async () => {
    await enableFlag("price_drop_alerts")
    const offer = await anOffer()
    await basePrice(offer, 2000)
    await watchPriceDrop(offer)
    await livePromo(offer, 1500)
    await claimDueAlertsOfType(knex, "PRICE_DROP")

    await expect(
      client.query(`UPDATE ubid_alert_notification SET now_minor = 1`)
    ).rejects.toThrow(/append-only/)
    await expect(client.query(`DELETE FROM ubid_alert_notification`)).rejects.toThrow(
      /append-only/
    )
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("🔒 opt-out suppresses, and is checked before anything is decided", () => {
  it("🔑 a withdrawn buyer is told nothing about a real price drop", async () => {
    await enableFlag("price_drop_alerts")
    const offer = await anOffer()
    await basePrice(offer, 2000)
    const sub = await watchPriceDrop(offer)
    await livePromo(offer, 1500)

    const pref = await setOptOut(knex, BUYER, true)
    expect(pref.alerts_opted_out).toBe(true)
    expect(pref.opted_out_at).toBeInstanceOf(Date)
    expect(await isOptedOut(knex, BUYER)).toBe(true)

    const result = await claimDueAlertsOfType(knex, "PRICE_DROP")
    expect(result.claimed).toEqual([])
    expect(result.skipped.map((s) => s.reason)).toEqual(["opted_out"])
    // Nothing was claimed, so nothing is burnt: opting back in still works.
    expect(await claimsForSubscription(knex, sub.id)).toEqual([])
  })

  it("🔑 a withdrawn buyer is told nothing about a real restock", async () => {
    await enableFlag("back_in_stock_alerts")
    const offer = await anOffer()
    const item = await stock(offer, 0)
    const sub = await watchBackInStock(offer)
    await setStock(item, 6)
    await setOptOut(knex, BUYER, true)

    const result = await claimDueAlertsOfType(knex, "BACK_IN_STOCK")
    expect(result.claimed).toEqual([])
    expect(result.skipped.map((s) => s.reason)).toEqual(["opted_out"])
    expect(await claimsForSubscription(knex, sub.id)).toEqual([])
  })

  it("opting back in restores the alert on the next pass", async () => {
    await enableFlag("price_drop_alerts")
    const offer = await anOffer()
    await basePrice(offer, 2000)
    await watchPriceDrop(offer)
    await livePromo(offer, 1500)

    await setOptOut(knex, BUYER, true)
    expect((await claimDueAlertsOfType(knex, "PRICE_DROP")).claimed).toEqual([])

    const back = await setOptOut(knex, BUYER, false)
    expect(back.alerts_opted_out).toBe(false)
    // ⚖️ The evidence timestamp is cleared with the withdrawal, so a live buyer
    // never looks withdrawn.
    expect(back.opted_out_at).toBeNull()

    expect((await claimDueAlertsOfType(knex, "PRICE_DROP")).claimed).toHaveLength(1)
  })

  it("🔒 the DATABASE refuses a withdrawal with no evidence of when", async () => {
    await expect(
      client.query(
        `INSERT INTO ubid_alert_preference (customer_id, alerts_opted_out) VALUES ($1, true)`,
        [BUYER]
      )
    ).rejects.toThrow(/ubid_ap_evidence_ck/)
  })

  it("an unreadable preference suppresses rather than sends", async () => {
    const broken = {
      raw: async (sql: string, binds: Record<string, unknown> = {}) => {
        if (sql.includes("ubid_alert_preference")) {
          throw new Error("relation is unavailable")
        }
        return knex.raw(sql, binds)
      },
    }
    expect(await isOptedOut(broken, BUYER)).toBe(true)
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("the watches themselves", () => {
  it("a buyer asking twice has asked once", async () => {
    await enableFlag("price_drop_alerts")
    const offer = await anOffer()
    await basePrice(offer, 2000)
    const first = await watchPriceDrop(offer)
    const second = await watchPriceDrop(offer)
    expect(second.id).toBe(first.id)
    expect(await subscriptionsForCustomer(knex, BUYER)).toHaveLength(1)
  })

  it("a price watch with no resolvable price is refused outright", async () => {
    const offer = await anOffer()
    await expect(watchPriceDrop(offer)).rejects.toThrow(AlertSubscriptionRejected)
  })

  it("a cancelled watch produces nothing and cannot be cancelled by a stranger", async () => {
    await enableFlag("price_drop_alerts")
    const offer = await anOffer()
    await basePrice(offer, 2000)
    const sub = await watchPriceDrop(offer)
    await livePromo(offer, 1500)

    expect(await cancelSubscription(knex, "cus_someone_else", sub.id)).toBe(false)
    expect(await cancelSubscription(knex, BUYER, sub.id)).toBe(true)
    expect(await cancelSubscription(knex, BUYER, sub.id)).toBe(false)

    expect((await claimDueAlertsOfType(knex, "PRICE_DROP")).claimed).toEqual([])
  })

  it("🔑 an offer whose seller has closed is not announced", async () => {
    await enableFlag("price_drop_alerts")
    const offer = await anOffer()
    await basePrice(offer, 2000)
    await watchPriceDrop(offer)
    await livePromo(offer, 1500)
    await client.query(`UPDATE seller SET status = 'suspended' WHERE id = $1`, [SELLER])

    const result = await claimDueAlertsOfType(knex, "PRICE_DROP")
    expect(result.claimed).toEqual([])
    expect(result.skipped.map((s) => s.reason)).toEqual(["offer_unavailable"])
  })

  it("🔑 a buyer with no email address is unaddressable, not notified", async () => {
    await enableFlag("price_drop_alerts")
    const offer = await anOffer()
    await basePrice(offer, 2000)
    const sub = await watchPriceDrop(offer)
    await livePromo(offer, 1500)
    await client.query(`UPDATE customer SET email = NULL WHERE id = $1`, [BUYER])

    const result = await claimDueAlertsOfType(knex, "PRICE_DROP")
    expect(result.claimed).toEqual([])
    expect(result.skipped.map((s) => s.reason)).toEqual(["unaddressable"])
    expect(await claimsForSubscription(knex, sub.id)).toEqual([])

    // The decision function refuses on its own too, not only the run.
    const decision = await priceDropAlertFor(knex, await recipientFor(sub.id), new Date(), 30)
    expect(decision.alert).toBeNull()
    expect(decision.reason).toBe("unaddressable")
  })
})
