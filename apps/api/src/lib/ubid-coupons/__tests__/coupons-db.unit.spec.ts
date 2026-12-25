/**
 * Phase 2 · the coupon wallet, against a real database.
 *
 * ⚠️ NOT RUN. Written, not executed — the host is shared and the supervisor
 * runs the suite.
 *
 * The claims under test:
 *
 *   * a COUPON prize becomes a REAL Medusa promotion — the module's own tables,
 *     its own enum values, its own campaign window — and not a second discount
 *     system of ours;
 *   * ⛔ AN EXPIRED COUPON CANNOT BE APPLIED, and cannot even be recorded as
 *     redeemed, because the database refuses it;
 *   * 🔑 the same idempotency key never grants twice, including when two
 *     requests arrive at the same instant;
 *   * every countdown is the campaign's real `ends_at` minus the server clock,
 *     never a duration stored at issue time.
 *
 * Positive controls throughout: each refusal is asserted beside the case that
 * must still succeed, because a wallet that shows nothing passes every test
 * about things it must not show.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { CouponRejected } from "../errors"
import { issueCoupon } from "../issue"
import {
  DEFAULT_EXPIRY_DAYS,
  campaignIdentifierFor,
  codeFor,
  percentFromBps,
  promotionInputFor,
  sqlPromotionWriter,
  validateSpec,
} from "../promotions"
import { couponForSpin, templateFor } from "../prizes"
import { couponApplicable, redeemCoupon, walletFor } from "../wallet"
import type { CouponSpec } from "../types"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_coupons_test_${Date.now()}`
const SECRET = "coupon-code-secret-long-enough"

let client: Client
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
let promotions: ReturnType<typeof sqlPromotionWriter>

/**
 * The Medusa promotion module's own tables, with the columns, enum CHECKs and
 * partial unique indexes it actually ships (v2.18). Stand-ins, as elsewhere in
 * this suite — but faithful ones, because the point of the test is that the
 * coupon mapping satisfies the module's real constraints.
 */
const PROMOTION_SCHEMA = `
  CREATE TABLE promotion_campaign (
    id text PRIMARY KEY,
    name text NOT NULL,
    description text,
    campaign_identifier text NOT NULL,
    starts_at timestamptz,
    ends_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    CONSTRAINT "IDX_campaign_identifier_unique" UNIQUE (campaign_identifier)
  );

  CREATE TABLE promotion (
    id text PRIMARY KEY,
    code text NOT NULL,
    campaign_id text REFERENCES promotion_campaign(id) ON UPDATE CASCADE ON DELETE SET NULL,
    is_automatic boolean NOT NULL DEFAULT false,
    type text NOT NULL,
    status text NOT NULL DEFAULT 'draft',
    is_tax_inclusive boolean NOT NULL DEFAULT false,
    "limit" integer,
    "used" integer NOT NULL DEFAULT 0,
    metadata jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    CONSTRAINT promotion_type_check CHECK (type IN ('standard','buyget')),
    CONSTRAINT promotion_status_check CHECK (status IN ('draft','active','inactive'))
  );
  CREATE UNIQUE INDEX "IDX_unique_promotion_code"
    ON promotion (code) WHERE deleted_at IS NULL;

  CREATE TABLE promotion_application_method (
    id text PRIMARY KEY,
    value numeric,
    raw_value jsonb,
    currency_code text,
    max_quantity integer,
    apply_to_quantity integer,
    buy_rules_min_quantity integer,
    type text NOT NULL,
    target_type text NOT NULL,
    allocation text,
    promotion_id text NOT NULL REFERENCES promotion(id) ON UPDATE CASCADE ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    CONSTRAINT application_method_type_check CHECK (type IN ('fixed','percentage')),
    CONSTRAINT application_method_target_type_check
      CHECK (target_type IN ('order','shipping_methods','items')),
    CONSTRAINT application_method_allocation_check
      CHECK (allocation IS NULL OR allocation IN ('each','across','once'))
  );
  CREATE UNIQUE INDEX "IDX_promotion_application_method_promotion_id_unique"
    ON promotion_application_method (promotion_id) WHERE deleted_at IS NULL;

  CREATE TABLE promotion_rule (
    id text PRIMARY KEY,
    description text,
    attribute text NOT NULL,
    operator text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    CONSTRAINT promotion_rule_operator_check
      CHECK (operator IN ('gte','lte','gt','lt','eq','ne','in'))
  );

  CREATE TABLE promotion_rule_value (
    id text PRIMARY KEY,
    promotion_rule_id text NOT NULL
      REFERENCES promotion_rule(id) ON UPDATE CASCADE ON DELETE CASCADE,
    value text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz
  );

  CREATE TABLE promotion_promotion_rule (
    promotion_id text NOT NULL REFERENCES promotion(id) ON UPDATE CASCADE ON DELETE CASCADE,
    promotion_rule_id text NOT NULL
      REFERENCES promotion_rule(id) ON UPDATE CASCADE ON DELETE CASCADE,
    PRIMARY KEY (promotion_id, promotion_rule_id)
  );
`

const PERCENT_SPEC = (over: Partial<CouponSpec> = {}): CouponSpec => ({
  customer_id: "cus_1",
  discount_type: "PERCENT",
  percent_bps: 2000,
  currency_code: "php",
  min_spend_minor: 50_000,
  source_type: "SPIN",
  source_id: "ubspin_abc",
  idempotency_key: "spin:ubspin_abc",
  ...over,
})

const FIXED_SPEC = (over: Partial<CouponSpec> = {}): CouponSpec => ({
  customer_id: "cus_1",
  discount_type: "FIXED",
  fixed_minor: 5_000,
  currency_code: "php",
  min_spend_minor: 20_000,
  source_type: "SPIN",
  source_id: "ubspin_fix",
  idempotency_key: "spin:ubspin_fix",
  ...over,
})

const enableWallet = async (config: Record<string, unknown> = { expiring_within_hours: 48 }) => {
  await client.query(
    `UPDATE ubid_engagement_flag SET enabled = true, config = $1::jsonb WHERE key = 'coupon_wallet'`,
    [JSON.stringify(config)]
  )
}

beforeAll(async () => {
  process.env.UBID_COUPON_CODE_SECRET = SECRET

  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`CREATE DATABASE "${DB}"`)
  await admin.end()

  client = conn(DB)
  await client.connect()
  knex = runnerFor(client)
  promotions = sqlPromotionWriter(knex)

  await client.query(PROMOTION_SCHEMA)
  for (const f of [
    "2026-12-25-ubid-engagement.sql",
    "2026-12-25-ubid-engagement-rewards.sql",
    "2026-12-25-ubid-coupons.sql",
  ]) {
    await client.query(fs.readFileSync(path.join(MIGRATIONS, f), "utf8"))
  }

  racers = Array.from({ length: 6 }, () => conn(DB))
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
  process.env.UBID_COUPON_CODE_SECRET = SECRET
  // TRUNCATE, not DELETE: the delete trigger refuses a granted coupon on
  // purpose, and TRUNCATE does not fire row triggers. The guard is asserted
  // directly further down rather than worked around here.
  await client.query(`TRUNCATE ubid_coupon_grant, ubid_coupon_template`)
  await client.query(
    `TRUNCATE promotion_promotion_rule, promotion_rule_value, promotion_rule,
              promotion_application_method, promotion, promotion_campaign CASCADE`
  )
  await client.query(`TRUNCATE ubid_engagement_prize, ubid_engagement_spin CASCADE`)
  await client.query(`UPDATE ubid_engagement_flag SET enabled = false`)
})

// ═══════════════════════════════════════════════════════════════════════
describe("🔒 the mapping onto Medusa's promotion module", () => {
  it("percentages convert exactly, with no binary float in the string", () => {
    expect(percentFromBps(1000)).toBe("10")
    expect(percentFromBps(2000)).toBe("20")
    expect(percentFromBps(1250)).toBe("12.5")
    expect(percentFromBps(1205)).toBe("12.05")
    expect(percentFromBps(1210)).toBe("12.1")
    expect(percentFromBps(10000)).toBe("100")
    expect(percentFromBps(1)).toBe("0.01")
  })

  it("🔑 a percentage coupon maps onto the module's own enum values", () => {
    const input = promotionInputFor(PERCENT_SPEC(), { now: new Date("2026-12-25T00:00:00Z") })
    expect(input.type).toBe("standard")
    expect(input.status).toBe("active")
    expect(input.is_automatic).toBe(false)
    // Single use, enforced by the module rather than by us counting.
    expect(input.limit).toBe(1)
    expect(input.application_method).toMatchObject({
      type: "percentage",
      target_type: "order",
      allocation: "across",
      value: "20",
    })
  })

  it("🔑 the minimum spend is a promotion RULE, not a column we invented", () => {
    const input = promotionInputFor(PERCENT_SPEC({ min_spend_minor: 50_000 }), {
      now: new Date("2026-12-25T00:00:00Z"),
    })
    expect(input.rules).toEqual([
      { attribute: "item_total", operator: "gte", values: ["50000"] },
    ])
  })

  it("a zero minimum is NO rule, rather than a rule that constrains nothing", () => {
    const input = promotionInputFor(PERCENT_SPEC({ min_spend_minor: 0 }), {
      now: new Date("2026-12-25T00:00:00Z"),
    })
    expect(input.rules).toEqual([])
  })

  it("🔑 the 7-day expiry is a CAMPAIGN WINDOW", () => {
    const now = new Date("2026-12-25T10:00:00Z")
    const input = promotionInputFor(PERCENT_SPEC(), { now })
    expect(input.campaign.starts_at).toEqual(now)
    expect(input.campaign.ends_at.getTime() - now.getTime()).toBe(
      DEFAULT_EXPIRY_DAYS * 86_400_000
    )
    expect(input.campaign.campaign_identifier).toBe(campaignIdentifierFor(input.code))
  })

  it("a fixed coupon carries its currency; a fixed coupon without one is refused", () => {
    const input = promotionInputFor(FIXED_SPEC(), { now: new Date() })
    expect(input.application_method).toMatchObject({
      type: "fixed",
      value: "5000",
      currency_code: "php",
    })
    expect(() => validateSpec(FIXED_SPEC({ currency_code: null }))).toThrow(/needs a currency/)
  })

  it("refuses the shapes the grant table would refuse anyway, before writing anything", () => {
    expect(() => validateSpec(PERCENT_SPEC({ percent_bps: 0 }))).toThrow(CouponRejected)
    expect(() => validateSpec(PERCENT_SPEC({ percent_bps: 10001 }))).toThrow(/1\.\.10000/)
    expect(() => validateSpec(PERCENT_SPEC({ percent_bps: 12.5 as number }))).toThrow(CouponRejected)
    expect(() => validateSpec(FIXED_SPEC({ fixed_minor: 0 }))).toThrow(CouponRejected)
    expect(() => validateSpec(FIXED_SPEC({ fixed_minor: 1.5 as number }))).toThrow(/integer/)
    expect(() => validateSpec(PERCENT_SPEC({ min_spend_minor: -1 }))).toThrow(/non-negative/)
    expect(() => validateSpec(PERCENT_SPEC({ currency_code: "PHP" }))).toThrow(/lowercase/)
    expect(() => validateSpec(PERCENT_SPEC({ fixed_minor: 100 }))).toThrow(/cannot also carry/)
  })

  it("🔑 the code is derived from the key, keyed, and not guessable from the key alone", () => {
    const a = codeFor("spin:ubspin_abc", SECRET)
    expect(codeFor("spin:ubspin_abc", SECRET)).toBe(a)
    expect(codeFor("spin:ubspin_abd", SECRET)).not.toBe(a)
    expect(codeFor("spin:ubspin_abc", "a-completely-different-secret")).not.toBe(a)
    expect(a).toMatch(/^UBID-[0-9A-HJKMNP-TV-Z]{16}$/)
    expect(a).not.toContain("ubspin")
  })

  it("🔑 refuses to issue at all without a secret, rather than minting a guessable code", () => {
    // The secret is a DEFAULTED PARAMETER, and an explicitly passed `undefined`
    // still triggers the default in JavaScript — so passing one would read the
    // env this suite sets and assert nothing. Both variables `codeFor` falls
    // back to are removed instead, and restored afterwards whatever happens.
    const secret = process.env.UBID_COUPON_CODE_SECRET
    const pepper = process.env.UBID_ENGAGEMENT_HASH_PEPPER
    delete process.env.UBID_COUPON_CODE_SECRET
    delete process.env.UBID_ENGAGEMENT_HASH_PEPPER
    try {
      expect(() => codeFor("spin:x")).toThrow(/at least 16 characters/)
      expect(() => codeFor("spin:x", undefined)).toThrow(CouponRejected)
    } finally {
      if (secret === undefined) delete process.env.UBID_COUPON_CODE_SECRET
      else process.env.UBID_COUPON_CODE_SECRET = secret
      if (pepper === undefined) delete process.env.UBID_ENGAGEMENT_HASH_PEPPER
      else process.env.UBID_ENGAGEMENT_HASH_PEPPER = pepper
    }
    // Too short to be a key is refused just as hard; the positive control says
    // the refusal is not simply "always throws".
    expect(() => codeFor("spin:x", "short")).toThrow(CouponRejected)
    expect(codeFor("spin:x", SECRET)).toMatch(/^UBID-[0-9A-HJKMNP-TV-Z]{16}$/)
  })
})

// ═══════════════════════════════════════════════════════════════════════
describe("🔒 issuing writes a real promotion", () => {
  it("writes the promotion, its application method, its rule and its campaign", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC())
    expect(issued.duplicate).toBe(false)
    expect(issued.code).toBe(codeFor("spin:ubspin_abc", SECRET))

    const { rows } = await client.query(
      `SELECT p.id, p.code, p.type, p.status, p.is_automatic, p."limit", p."used",
              am.type AS method_type, am.value, am.target_type, am.allocation,
              am.currency_code,
              c.starts_at, c.ends_at, c.campaign_identifier,
              pr.attribute, pr.operator, prv.value AS rule_value
         FROM promotion p
         JOIN promotion_application_method am ON am.promotion_id = p.id
         JOIN promotion_campaign c ON c.id = p.campaign_id
         LEFT JOIN promotion_promotion_rule ppr ON ppr.promotion_id = p.id
         LEFT JOIN promotion_rule pr ON pr.id = ppr.promotion_rule_id
         LEFT JOIN promotion_rule_value prv ON prv.promotion_rule_id = pr.id
        WHERE p.code = $1`,
      [issued.code]
    )
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(row.type).toBe("standard")
    expect(row.status).toBe("active")
    expect(row.is_automatic).toBe(false)
    expect(Number(row.limit)).toBe(1)
    expect(Number(row.used)).toBe(0)
    expect(row.method_type).toBe("percentage")
    expect(Number(row.value)).toBe(20)
    expect(row.target_type).toBe("order")
    expect(row.allocation).toBe("across")
    expect(row.attribute).toBe("item_total")
    expect(row.operator).toBe("gte")
    expect(row.rule_value).toBe("50000")

    // The expiry is the campaign's, and it is seven days wide.
    const span = new Date(row.ends_at).getTime() - new Date(row.starts_at).getTime()
    expect(span).toBe(DEFAULT_EXPIRY_DAYS * 86_400_000)
    expect(issued.expires_at.toISOString()).toBe(new Date(row.ends_at).toISOString())
  })

  it("links the grant to the promotion it created", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC())
    const { rows } = await client.query(
      `SELECT promotion_id, promotion_code, campaign_id, customer_id, min_spend_minor
         FROM ubid_coupon_grant WHERE id = $1`,
      [issued.grant_id]
    )
    expect(rows[0].promotion_id).toBe(issued.promotion_id)
    expect(rows[0].promotion_code).toBe(issued.code)
    expect(rows[0].campaign_id).toBe(issued.campaign_id)
    expect(rows[0].customer_id).toBe("cus_1")
    expect(Number(rows[0].min_spend_minor)).toBe(50_000)
  })

  it("a fixed coupon writes a fixed application method in minor units", async () => {
    const issued = await issueCoupon(knex, promotions, FIXED_SPEC())
    const { rows } = await client.query(
      `SELECT am.type, am.value, am.currency_code
         FROM promotion_application_method am
         JOIN promotion p ON p.id = am.promotion_id
        WHERE p.code = $1`,
      [issued.code]
    )
    expect(rows[0].type).toBe("fixed")
    expect(Number(rows[0].value)).toBe(5_000)
    expect(rows[0].currency_code).toBe("php")
  })

  it("⛔ the grant carries no order or payment reference, and the schema has no room for one", async () => {
    const { rows } = await client.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'ubid_coupon_grant'`
    )
    const columns = rows.map((r) => String(r.column_name))
    expect(columns).not.toContain("order_id")
    expect(columns).not.toContain("payment_id")
    expect(columns).not.toContain("cart_id")
  })
})

// ═══════════════════════════════════════════════════════════════════════
describe("🔒 the same idempotency key never grants twice", () => {
  it("🔑 a second issue with the same key returns the ORIGINAL coupon", async () => {
    const first = await issueCoupon(knex, promotions, PERCENT_SPEC())
    const second = await issueCoupon(knex, promotions, PERCENT_SPEC())

    expect(second.duplicate).toBe(true)
    expect(second.promotion_id).toBe(first.promotion_id)
    expect(second.code).toBe(first.code)
    expect(second.grant_id).toBe(first.grant_id)

    // The proof is the count: a second grant would read 2.
    const promos = await client.query(`SELECT count(*)::int AS n FROM promotion`)
    const grants = await client.query(`SELECT count(*)::int AS n FROM ubid_coupon_grant`)
    expect(promos.rows[0].n).toBe(1)
    expect(grants.rows[0].n).toBe(1)
  })

  it("positive control: a DIFFERENT key issues a second, different coupon", async () => {
    const a = await issueCoupon(knex, promotions, PERCENT_SPEC())
    const b = await issueCoupon(
      knex,
      promotions,
      PERCENT_SPEC({ source_id: "ubspin_xyz", idempotency_key: "spin:ubspin_xyz" })
    )
    expect(b.duplicate).toBe(false)
    expect(b.promotion_id).not.toBe(a.promotion_id)
    expect(b.code).not.toBe(a.code)
    const promos = await client.query(`SELECT count(*)::int AS n FROM promotion`)
    expect(promos.rows[0].n).toBe(2)
  })

  it("🔑 the grant table's UNIQUE constraint — not a code path — is what refuses", async () => {
    await issueCoupon(knex, promotions, PERCENT_SPEC())
    await expect(
      client.query(
        `INSERT INTO ubid_coupon_grant
           (id, customer_id, source_type, discount_type, percent_bps, min_spend_minor, idempotency_key)
         VALUES ('ubcpn_dupe','cus_1','SPIN','PERCENT',2000,0,'spin:ubspin_abc')`
      )
    ).rejects.toThrow()
  })

  it("🔑 PARALLEL: six simultaneous issues of the same key produce ONE promotion", async () => {
    // A genuine race: six connections, released together, each running the
    // whole issue path. Both guards are in play — our unique idempotency key
    // and Medusa's unique promotion code — and the result has to be one coupon.
    let arrived = 0
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const waitForAll = async () => {
      arrived += 1
      if (arrived >= racers.length) release()
      await gate
    }

    const outcomes = await Promise.all(
      racers.map(async (c) => {
        const runner = runnerFor(c)
        await waitForAll()
        try {
          return await issueCoupon(runner, sqlPromotionWriter(runner), PERCENT_SPEC())
        } catch (e) {
          return e as Error
        }
      })
    )

    const issued = outcomes.filter((o): o is Awaited<ReturnType<typeof issueCoupon>> => !(o instanceof Error))
    // Everyone gets an answer, and every answer names the same coupon.
    expect(issued.length).toBe(racers.length)
    const promotionIds = new Set(issued.map((i) => i.promotion_id))
    expect(promotionIds.size).toBe(1)

    const promos = await client.query(`SELECT count(*)::int AS n FROM promotion`)
    const campaigns = await client.query(`SELECT count(*)::int AS n FROM promotion_campaign`)
    const grants = await client.query(`SELECT count(*)::int AS n FROM ubid_coupon_grant`)
    expect(promos.rows[0].n).toBe(1)
    expect(campaigns.rows[0].n).toBe(1)
    expect(grants.rows[0].n).toBe(1)
  }, 30000)
})

// ═══════════════════════════════════════════════════════════════════════
describe("🔒 the wallet reads real expiries", () => {
  beforeEach(enableWallet)

  it("lists an issued coupon as active, with its terms", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC())
    const wallet = await walletFor(knex, "cus_1")

    expect(wallet.active).toHaveLength(1)
    expect(wallet.used).toHaveLength(0)
    expect(wallet.expired).toHaveLength(0)
    const coupon = wallet.active[0]
    expect(coupon.code).toBe(issued.code)
    expect(coupon.status).toBe("ACTIVE")
    expect(coupon.discount_type).toBe("PERCENT")
    expect(coupon.percent_bps).toBe(2000)
    expect(coupon.min_spend_minor).toBe(50_000)
    expect(coupon.expires_at).toBe(issued.expires_at.toISOString())
  })

  it("🔑 the countdown is READ from the campaign, not stored at issue time", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC())
    const before = await walletFor(knex, "cus_1")
    // Seven days, give or take the time the test took.
    expect(before.active[0].seconds_remaining).toBeGreaterThan(7 * 86_400 - 120)
    expect(before.active[0].seconds_remaining).toBeLessThanOrEqual(7 * 86_400)

    // Move the REAL expiry. Nothing else changes.
    await client.query(
      `UPDATE promotion_campaign SET ends_at = now() + interval '2 hours' WHERE id = $1`,
      [issued.campaign_id]
    )

    const after = await walletFor(knex, "cus_1")
    expect(after.active[0].seconds_remaining).toBeGreaterThan(7_100)
    expect(after.active[0].seconds_remaining).toBeLessThanOrEqual(7_200)
    // A stored duration would still be reporting seven days here.
    expect(after.active[0].seconds_remaining).toBeLessThan(
      before.active[0].seconds_remaining as number
    )
  })

  it("an expiring coupon is still ACTIVE, and listed in both places", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC())
    await client.query(
      `UPDATE promotion_campaign SET ends_at = now() + interval '3 hours' WHERE id = $1`,
      [issued.campaign_id]
    )
    const wallet = await walletFor(knex, "cus_1")
    expect(wallet.expiring).toHaveLength(1)
    expect(wallet.expiring[0].status).toBe("EXPIRING")
    // Still usable, so still counted among the usable ones.
    expect(wallet.active.map((c) => c.code)).toContain(issued.code)
  })

  it("the expiring window is configurable, and respected", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC())
    await client.query(
      `UPDATE promotion_campaign SET ends_at = now() + interval '72 hours' WHERE id = $1`,
      [issued.campaign_id]
    )
    await enableWallet({ expiring_within_hours: 24 })
    expect((await walletFor(knex, "cus_1")).expiring).toHaveLength(0)
    await enableWallet({ expiring_within_hours: 96 })
    expect((await walletFor(knex, "cus_1")).expiring).toHaveLength(1)
  })

  it("🔑 an expired coupon moves to `expired`, with the countdown clamped at zero", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC())
    await client.query(
      `UPDATE promotion_campaign SET ends_at = now() - interval '1 hour' WHERE id = $1`,
      [issued.campaign_id]
    )
    const wallet = await walletFor(knex, "cus_1")
    expect(wallet.active).toHaveLength(0)
    expect(wallet.expired).toHaveLength(1)
    expect(wallet.expired[0].status).toBe("EXPIRED")
    // Not a negative countdown, and not a countdown still running.
    expect(wallet.expired[0].seconds_remaining).toBe(0)
  })

  it("a redeemed coupon moves to `used`", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC())
    const result = await redeemCoupon(knex, { customer_id: "cus_1", code: issued.code })
    expect(result.redeemed).toBe(true)
    const wallet = await walletFor(knex, "cus_1")
    expect(wallet.active).toHaveLength(0)
    expect(wallet.used).toHaveLength(1)
    expect(wallet.used[0].redeemed_at).not.toBeNull()
  })

  it("a coupon used up through Medusa's own usage limit reads as expired", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC())
    // The module increments `used`; one is the limit we set.
    await client.query(`UPDATE promotion SET "used" = 1 WHERE id = $1`, [issued.promotion_id])
    const wallet = await walletFor(knex, "cus_1")
    expect(wallet.active).toHaveLength(0)
    expect(wallet.expired).toHaveLength(1)
  })

  it("🔑 the kill switch empties the wallet, and the positive control fills it", async () => {
    await issueCoupon(knex, promotions, PERCENT_SPEC())
    await client.query(`UPDATE ubid_engagement_flag SET enabled = false WHERE key = 'coupon_wallet'`)
    const off = await walletFor(knex, "cus_1")
    expect(off.active).toHaveLength(0)
    expect(off.used).toHaveLength(0)
    expect(off.expired).toHaveLength(0)

    await enableWallet()
    expect((await walletFor(knex, "cus_1")).active).toHaveLength(1)
  })

  it("🔑 one customer never sees another's coupons", async () => {
    await issueCoupon(knex, promotions, PERCENT_SPEC({ customer_id: "cus_1" }))
    await issueCoupon(
      knex,
      promotions,
      PERCENT_SPEC({
        customer_id: "cus_2",
        source_id: "ubspin_two",
        idempotency_key: "spin:ubspin_two",
      })
    )
    const one = await walletFor(knex, "cus_1")
    const two = await walletFor(knex, "cus_2")
    expect(one.active).toHaveLength(1)
    expect(two.active).toHaveLength(1)
    expect(one.active[0].code).not.toBe(two.active[0].code)
  })

  it("the wallet's clock is the server's", async () => {
    await issueCoupon(knex, promotions, PERCENT_SPEC())
    const wallet = await walletFor(knex, "cus_1")
    expect(Date.parse(wallet.server_now)).not.toBeNaN()
  })
})

// ═══════════════════════════════════════════════════════════════════════
describe("⛔ an expired coupon cannot be applied", () => {
  beforeEach(enableWallet)

  const expire = async (campaign_id: string) => {
    await client.query(
      `UPDATE promotion_campaign SET ends_at = now() - interval '1 second' WHERE id = $1`,
      [campaign_id]
    )
  }

  it("positive control: a LIVE coupon over the minimum spend is applicable", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC())
    const check = await couponApplicable(knex, {
      customer_id: "cus_1",
      code: issued.code,
      item_total_minor: 50_000,
    })
    expect(check.applicable).toBe(true)
    expect(check.reason).toBeNull()
  })

  it("🔑 an expired coupon is NOT applicable, and says why", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC())
    await expire(issued.campaign_id)
    const check = await couponApplicable(knex, {
      customer_id: "cus_1",
      code: issued.code,
      item_total_minor: 500_000,
    })
    expect(check.applicable).toBe(false)
    expect(check.reason).toMatch(/expired/i)
    expect(check.coupon?.status).toBe("EXPIRED")
  })

  it("🔑 an expired coupon cannot even be RECORDED as redeemed — the trigger refuses", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC())
    await expire(issued.campaign_id)

    // Straight at the table, bypassing every line of application code.
    await expect(
      client.query(`UPDATE ubid_coupon_grant SET redeemed_at = now() WHERE id = $1`, [
        issued.grant_id,
      ])
    ).rejects.toThrow(/expired or is no longer active/)

    // And it is still not marked used.
    const { rows } = await client.query(
      `SELECT redeemed_at FROM ubid_coupon_grant WHERE id = $1`,
      [issued.grant_id]
    )
    expect(rows[0].redeemed_at).toBeNull()
  })

  it("positive control: the SAME direct UPDATE succeeds while the coupon is live", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC())
    await expect(
      client.query(`UPDATE ubid_coupon_grant SET redeemed_at = now() WHERE id = $1`, [
        issued.grant_id,
      ])
    ).resolves.toBeDefined()
  })

  it("a coupon whose promotion was switched off or deleted is refused too", async () => {
    const inactive = await issueCoupon(knex, promotions, PERCENT_SPEC())
    await client.query(`UPDATE promotion SET status = 'inactive' WHERE id = $1`, [
      inactive.promotion_id,
    ])
    const check = await couponApplicable(knex, {
      customer_id: "cus_1",
      code: inactive.code,
      item_total_minor: 500_000,
    })
    expect(check.applicable).toBe(false)

    await expect(
      client.query(`UPDATE ubid_coupon_grant SET redeemed_at = now() WHERE id = $1`, [
        inactive.grant_id,
      ])
    ).rejects.toThrow(/expired or is no longer active/)
  })

  it("🔑 below the minimum spend is refused, at it is allowed", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC({ min_spend_minor: 50_000 }))
    const below = await couponApplicable(knex, {
      customer_id: "cus_1",
      code: issued.code,
      item_total_minor: 49_999,
    })
    expect(below.applicable).toBe(false)
    expect(below.reason).toMatch(/minimum spend/)

    const at = await couponApplicable(knex, {
      customer_id: "cus_1",
      code: issued.code,
      item_total_minor: 50_000,
    })
    expect(at.applicable).toBe(true)
  })

  it("the minimum spend compared against is the one ON THE RULE", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC({ min_spend_minor: 50_000 }))
    // Change the rule the cart will be judged against, not our mirrored copy.
    await client.query(`UPDATE promotion_rule_value SET value = '10000'`)
    const check = await couponApplicable(knex, {
      customer_id: "cus_1",
      code: issued.code,
      item_total_minor: 20_000,
    })
    expect(check.coupon?.min_spend_minor).toBe(10_000)
    expect(check.applicable).toBe(true)
  })

  it("an unknown code and somebody else's code get the same answer", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC({ customer_id: "cus_1" }))
    const stranger = await couponApplicable(knex, {
      customer_id: "cus_other",
      code: issued.code,
      item_total_minor: 500_000,
    })
    const unknown = await couponApplicable(knex, {
      customer_id: "cus_other",
      code: "UBID-DOESNOTEXIST1",
      item_total_minor: 500_000,
    })
    expect(stranger.applicable).toBe(false)
    expect(stranger.reason).toBe(unknown.reason)
    expect(stranger.coupon).toBeNull()
  })

  it("🔑 a coupon cannot be redeemed twice", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC())
    expect((await redeemCoupon(knex, { customer_id: "cus_1", code: issued.code })).redeemed).toBe(true)
    const again = await redeemCoupon(knex, { customer_id: "cus_1", code: issued.code })
    expect(again.redeemed).toBe(false)
    expect(again.reason).toMatch(/already been used/)
  })

  it("the terms of a granted coupon cannot be edited afterwards", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC())
    await expect(
      client.query(`UPDATE ubid_coupon_grant SET percent_bps = 9000 WHERE id = $1`, [
        issued.grant_id,
      ])
    ).rejects.toThrow(/cannot be changed/)
    await expect(
      client.query(`UPDATE ubid_coupon_grant SET customer_id = 'cus_thief' WHERE id = $1`, [
        issued.grant_id,
      ])
    ).rejects.toThrow(/cannot be changed/)
  })

  it("a granted coupon cannot be deleted, only revoked", async () => {
    const issued = await issueCoupon(knex, promotions, PERCENT_SPEC())
    await expect(
      client.query(`DELETE FROM ubid_coupon_grant WHERE id = $1`, [issued.grant_id])
    ).rejects.toThrow(/cannot be deleted/)
    await expect(
      client.query(`UPDATE ubid_coupon_grant SET revoked_at = now() WHERE id = $1`, [
        issued.grant_id,
      ])
    ).resolves.toBeDefined()
    const check = await couponApplicable(knex, {
      customer_id: "cus_1",
      code: issued.code,
      item_total_minor: 500_000,
    })
    expect(check.applicable).toBe(false)
  })
})

// ═══════════════════════════════════════════════════════════════════════
describe("🔒 a COUPON prize becomes a coupon", () => {
  const seedTemplate = async (over: Record<string, unknown> = {}) => {
    const t = {
      code: "WELCOME20",
      label: "20% off",
      discount_type: "PERCENT",
      percent_bps: 2000,
      currency_code: "php",
      min_spend_minor: 50_000,
      expiry_days: 7,
      enabled: true,
      ...over,
    }
    await client.query(
      `INSERT INTO ubid_coupon_template
         (code, label, discount_type, percent_bps, fixed_minor, currency_code,
          min_spend_minor, expiry_days, enabled)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        t.code, t.label, t.discount_type, t.percent_bps,
        (t as Record<string, unknown>).fixed_minor ?? null,
        t.currency_code, t.min_spend_minor, t.expiry_days, t.enabled,
      ]
    )
    return t
  }

  const COUPON_PRIZE = {
    prize_type: "COUPON",
    promotion_code: "WELCOME20",
    label: "20% off your next order",
  }

  it("positive control: a won coupon prize issues a real coupon on the winner's account", async () => {
    await seedTemplate()
    await client.query(
      `UPDATE ubid_engagement_flag SET enabled = true WHERE key = 'coupon_issue'`
    )
    const issued = await couponForSpin(knex, promotions, {
      customer_id: "cus_winner",
      spin_id: "ubspin_win1",
      prize: COUPON_PRIZE,
    })
    expect(issued).not.toBeNull()
    expect(issued?.duplicate).toBe(false)

    const { rows } = await client.query(
      `SELECT customer_id, source_type, source_id, idempotency_key
         FROM ubid_coupon_grant WHERE promotion_id = $1`,
      [issued?.promotion_id]
    )
    expect(rows[0].customer_id).toBe("cus_winner")
    expect(rows[0].source_type).toBe("SPIN")
    expect(rows[0].source_id).toBe("ubspin_win1")
    expect(rows[0].idempotency_key).toBe("spin:ubspin_win1")
  })

  it("🔑 the SAME spin never issues two coupons", async () => {
    await seedTemplate()
    await client.query(`UPDATE ubid_engagement_flag SET enabled = true WHERE key = 'coupon_issue'`)
    const args = {
      customer_id: "cus_winner",
      spin_id: "ubspin_win2",
      prize: COUPON_PRIZE,
    }
    const first = await couponForSpin(knex, promotions, args)
    const second = await couponForSpin(knex, promotions, args)
    expect(second?.duplicate).toBe(true)
    expect(second?.promotion_id).toBe(first?.promotion_id)
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM promotion`)
    expect(rows[0].n).toBe(1)
  })

  it("a CREDIT or NOTHING prize issues no coupon, and does not pretend to", async () => {
    expect(
      await couponForSpin(knex, promotions, {
        customer_id: "cus_c",
        spin_id: "s",
        prize: { prize_type: "CREDIT", promotion_code: null, label: "PHP 5" },
      })
    ).toBeNull()
    expect(
      await couponForSpin(knex, promotions, {
        customer_id: "cus_c",
        spin_id: "s",
        prize: { prize_type: "NOTHING", promotion_code: null, label: "No prize" },
      })
    ).toBeNull()
  })

  it("🔑 a coupon prize that cannot be honoured is LOUD, never a silent nothing", async () => {
    await client.query(`UPDATE ubid_engagement_flag SET enabled = true WHERE key = 'coupon_issue'`)
    // No template at all.
    await expect(
      couponForSpin(knex, promotions, {
        customer_id: "cus_e",
        spin_id: "ubspin_e1",
        prize: COUPON_PRIZE,
      })
    ).rejects.toThrow(/does not exist/)

    // A template that is switched off.
    await seedTemplate({ enabled: false })
    await expect(
      couponForSpin(knex, promotions, {
        customer_id: "cus_e",
        spin_id: "ubspin_e2",
        prize: COUPON_PRIZE,
      })
    ).rejects.toThrow(/disabled/)
  })

  it("the issuing kill switch stops issuance, and says so rather than failing quietly", async () => {
    await seedTemplate()
    await expect(
      couponForSpin(knex, promotions, {
        customer_id: "cus_k",
        spin_id: "ubspin_k1",
        prize: COUPON_PRIZE,
      })
    ).rejects.toThrow(/switched off/)
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM promotion`)
    expect(rows[0].n).toBe(0)
  })

  it("the template's expiry_days is what the campaign window becomes", async () => {
    await seedTemplate({ expiry_days: 3 })
    await client.query(`UPDATE ubid_engagement_flag SET enabled = true WHERE key = 'coupon_issue'`)
    const issued = await couponForSpin(knex, promotions, {
      customer_id: "cus_exp",
      spin_id: "ubspin_exp",
      prize: COUPON_PRIZE,
    })
    const { rows } = await client.query(
      `SELECT starts_at, ends_at FROM promotion_campaign WHERE id = $1`,
      [issued?.campaign_id]
    )
    expect(new Date(rows[0].ends_at).getTime() - new Date(rows[0].starts_at).getTime()).toBe(
      3 * 86_400_000
    )
  })

  it("the database refuses a template that could not become a valid coupon", async () => {
    await expect(
      client.query(
        `INSERT INTO ubid_coupon_template (code, label, discount_type, percent_bps)
         VALUES ('BAD','Bad','PERCENT', 0)`
      )
    ).rejects.toThrow()
    await expect(
      client.query(
        `INSERT INTO ubid_coupon_template (code, label, discount_type, fixed_minor)
         VALUES ('BAD2','No currency','FIXED', 500)`
      )
    ).rejects.toThrow()
    await expect(
      client.query(
        `INSERT INTO ubid_coupon_template (code, label, discount_type, percent_bps, expiry_days)
         VALUES ('BAD3','Forever','PERCENT', 1000, 0)`
      )
    ).rejects.toThrow()
  })

  it("the prize table's promotion_code resolves to a template", async () => {
    const t = await seedTemplate()
    expect((await templateFor(knex, t.code))?.percent_bps).toBe(2000)
    expect(await templateFor(knex, "NOPE")).toBeNull()
  })
})
