/**
 * Phase 3 referrals, against a real database.
 *
 * ⛔⛔ NOT RUN. This file was written but never executed — the build host is
 * shared and was at load 3.8, so no test, build or Medusa boot was started from
 * the agent that wrote it. Every expectation below is an assertion about
 * intended behaviour that the supervisor must still confirm by running it.
 *
 *   cd apps/api && bun run test:unit -- src/lib/ubid-referral
 *
 * ⛔ THE RULE UNDER TEST, from the build plan §3 Phase 3:
 *
 *       both sides get credit only after the friend's first order is
 *       PAID AND DELIVERED — never at signup.
 *
 * The assertions that matter are the ones proving the cheap fraud cannot be
 * run: a signup pays nothing, a paid-but-undelivered order pays nothing, a
 * delivered-but-unpaid order pays nothing, a replay collides, and self, mutual
 * and re-referral are all refused by the SCHEMA and not merely by the code that
 * usually runs first. The positive control is the last describe block: a
 * genuine paid-and-delivered first order really does pay both sides the right
 * amounts, so none of the refusals above can be passing by refusing everything.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { balanceFor } from "../../ubid-engagement/ledger"
import { normalizeCode, newCode, CODE_PATTERN } from "../codes"
import { ReferralRejected } from "../errors"
import {
  ensureInviteCode,
  linkReferral,
  referralForReferred,
  revokeInviteCode,
} from "../invite"
import {
  creditKey,
  qualificationsForOrder,
  settleForOrder,
  settleForShipment,
  settlePending,
} from "../qualify"
import { DEFAULT_REFERRED_MINOR, DEFAULT_REFERRER_MINOR, rewardsFrom } from "../rewards"
import { deliveryForOrder, isFirstOrder, paymentForOrder } from "../signals"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_referral_test_${Date.now()}`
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

const REFERRER = "cus_referrer"
const FRIEND = "cus_friend"
const SELLER = "sel_1"

/** A real order row, only the columns the referral reads. */
const seedOrder = async (
  id: string,
  customer_id: string,
  over: { created_at?: string; canceled_at?: string | null } = {}
) => {
  await client.query(
    `INSERT INTO "order" (id, customer_id, currency_code, status, created_at, canceled_at)
     VALUES ($1, $2, 'php', 'pending', COALESCE($3::timestamptz, now()), $4::timestamptz)`,
    [id, customer_id, over.created_at ?? null, over.canceled_at ?? null]
  )
  return id
}

/**
 * Money that really cleared: what `recordCapture` writes for one order. The
 * capture_id is what makes it a capture rather than an adjustment.
 */
const seedCapture = async (order_id: string, gross_minor = 120_000) => {
  await client.query(
    `INSERT INTO ubid_ledger_entry
       (id, kind, state, seller_id, order_id, capture_id, currency_code, amount_minor, idempotency_key)
     VALUES ($1,'SELLER_GROSS','AVAILABLE',$2,$3,$4,'php',$5,$6)`,
    [
      `ule_${order_id}_gross`,
      SELLER,
      order_id,
      `cap_${order_id}`,
      gross_minor,
      `capture:cap_${order_id}:gross:${order_id}`,
    ]
  )
}

const seedRefund = async (order_id: string, amount_minor = 50_000) => {
  await client.query(
    `INSERT INTO ubid_ledger_entry
       (id, kind, state, seller_id, order_id, refund_id, currency_code, amount_minor, idempotency_key)
     VALUES ($1,'REFUND','AVAILABLE',$2,$3,$4,'php',$5,$6)`,
    [
      `ule_${order_id}_refund`,
      SELLER,
      order_id,
      `ref_${order_id}`,
      -amount_minor,
      `refund:ref_${order_id}:${order_id}`,
    ]
  )
}

/** A parcel, in whatever state the carrier has put it in. */
const seedShipment = async (
  id: string,
  order_id: string,
  state = "IN_TRANSIT"
): Promise<string> => {
  await client.query(
    `INSERT INTO ubid_shipment (id, order_id, seller_id, carrier, service_code, awb, state)
     VALUES ($1, $2, $3, 'mock-ph', 'STD', $4, $5)`,
    [id, order_id, SELLER, `AWB_${id}`, state]
  )
  return id
}

/**
 * The authoritative delivery signal, written the way the shipping lane writes
 * it: a state transition on the shipment row. Nothing here calls the referral
 * lane — the queue row must appear on its own.
 */
const deliverShipment = async (id: string, at?: string) => {
  await client.query(
    `UPDATE ubid_shipment
        SET state = 'DELIVERED', delivered_at = COALESCE($2::timestamptz, now()), updated_at = now()
      WHERE id = $1`,
    [id, at ?? null]
  )
}

const setFlag = async (enabled: boolean, config?: Record<string, unknown>) => {
  await client.query(
    `UPDATE ubid_engagement_flag
        SET enabled = $1, config = COALESCE($2::jsonb, config)
      WHERE key = 'referral_invite'`,
    [enabled, config ? JSON.stringify(config) : null]
  )
}

const ledgerRows = async (customer_id?: string) => {
  const res = await client.query(
    customer_id
      ? `SELECT * FROM ubid_engagement_ledger_entry WHERE customer_id = $1 ORDER BY created_at`
      : `SELECT * FROM ubid_engagement_ledger_entry ORDER BY created_at`,
    customer_id ? [customer_id] : []
  )
  return res.rows
}

const referralRow = async (id: string) => {
  const res = await client.query(`SELECT * FROM ubid_referral WHERE id = $1`, [id])
  return res.rows[0]
}

/**
 * A timestamp a few minutes after `link()` stamped `linked_at` with now().
 * Hard-coded calendar dates drift past the wall clock and silently start
 * tripping the predates-the-link guard instead of the rule under test.
 */
const afterLink = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000).toISOString()

/** Referrer gets a code, friend claims it. Nothing is paid by this. */
const link = async (referrer = REFERRER, friend = FRIEND) => {
  const code = await ensureInviteCode(knex, referrer)
  return linkReferral(knex, { code: code.code, referred_customer_id: friend })
}

beforeAll(async () => {
  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`CREATE DATABASE "${DB}"`)
  await admin.end()
  client = conn(DB)
  await client.connect()

  for (const f of [
    // The rewards ledger and the flag table the referral grants through.
    "2026-12-25-ubid-engagement.sql",
    // ubid_shipment: the authoritative delivery record.
    "2026-09-04-ubid-shipping.sql",
    // uBid's own money core: the authoritative payment record. Read only.
    "2026-09-04-ubid-ledger.sql",
    "2026-12-25-ubid-referral.sql",
  ]) {
    await client.query(fs.readFileSync(path.join(MIGRATIONS, f), "utf8"))
  }

  // Medusa's order table is not created by any ops/ migration. Only the columns
  // the referral actually reads are declared.
  await client.query(`CREATE TABLE "order" (
    id text PRIMARY KEY,
    customer_id text,
    currency_code text NOT NULL,
    status text NOT NULL,
    is_draft_order boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    canceled_at timestamptz,
    deleted_at timestamptz
  )`)
}, 60000)

afterAll(async () => {
  if (client) await client.end()
  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`DROP DATABASE IF EXISTS "${DB}"`)
  await admin.end()
}, 60000)

beforeEach(async () => {
  await client.query(
    `TRUNCATE ubid_referral_qualification, ubid_referral, ubid_referral_code,
              ubid_engagement_ledger_entry, ubid_ledger_entry, ubid_shipment, "order"`
  )
  await setFlag(true, {
    referrer_reward_minor: DEFAULT_REFERRER_MINOR,
    referred_reward_minor: DEFAULT_REFERRED_MINOR,
    currency_code: "php",
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("⛔ a signup pays NOTHING", () => {
  it("links the account and credits neither side", async () => {
    const referral = await link()

    expect(referral.status).toBe("LINKED")
    expect(referral.referrer_customer_id).toBe(REFERRER)
    expect(referral.referred_customer_id).toBe(FRIEND)
    // The row has no amounts to fill, which is the structural half of the rule.
    expect(referral.reward_referrer_minor).toBeNull()
    expect(referral.reward_referred_minor).toBeNull()
    expect(referral.paid_at).toBeNull()
    expect(referral.qualifying_order_id).toBeNull()

    expect(await ledgerRows()).toHaveLength(0)
    expect((await balanceFor(knex, REFERRER, "php")).balance_minor).toBe(0)
    expect((await balanceFor(knex, FRIEND, "php")).balance_minor).toBe(0)
  })

  it("🔒 the DATABASE refuses a row that claims to have paid at signup", async () => {
    const referral = await link()
    // The shape a signup-pays implementation would have to write.
    await expect(
      client.query(
        `UPDATE ubid_referral
            SET status = 'PAID', paid_at = now(),
                reward_referrer_minor = 5000, reward_referred_minor = 5000,
                currency_code = 'php'
          WHERE id = $1`,
        [referral.id]
      )
    ).rejects.toThrow(/ubid_rf_paid_proof_ck/)
  })

  it("🔒 and refuses amounts without a payment moment", async () => {
    const referral = await link()
    await expect(
      client.query(
        `UPDATE ubid_referral SET reward_referrer_minor = 5000 WHERE id = $1`,
        [referral.id]
      )
    ).rejects.toThrow(/ubid_rf_amounts_together_ck/)
  })

  it("the signup path cannot reach the ledger at all", () => {
    // Structural, not behavioural: invite.ts imports no grant and no ledger, so
    // there is no code path from "a friend signed up" to money. If this ever
    // fails, the rule stopped being structural and became a convention.
    const source = fs.readFileSync(path.join(__dirname, "../invite.ts"), "utf8")
    expect(source).not.toMatch(/ubid_engagement_ledger_entry/)
    expect(source).not.toMatch(/from "\.\.\/ubid-engagement\/ledger"/)
    expect(source).not.toMatch(/\bgrant\(/)
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("⛔ PAID is not enough — an undelivered order pays nothing", () => {
  it("a captured payment with no delivery credits neither side", async () => {
    await link()
    await seedOrder("ord_1", FRIEND)
    await seedCapture("ord_1")

    expect((await paymentForOrder(knex, "ord_1")).paid).toBe(true)
    expect((await deliveryForOrder(knex, "ord_1")).delivered).toBe(false)

    const [out] = await settleForOrder(knex, "ord_1")
    expect(out.result).toBe("PENDING")
    if (out.result === "PENDING") {
      expect(out.reason).toMatch(/no carrier-confirmed delivery/)
    }

    // 🔑 There is nothing to settle because only a DELIVERY creates a queue
    // row. The undelivered case is not a check that could be forgotten.
    expect(await qualificationsForOrder(knex, "ord_1")).toHaveLength(0)
    expect(await ledgerRows()).toHaveLength(0)
  })

  it("a parcel short of delivered enqueues nothing", async () => {
    await link()
    await seedOrder("ord_2", FRIEND)
    await seedCapture("ord_2")
    await seedShipment("shp_2", "ord_2", "OUT_FOR_DELIVERY")

    expect(await qualificationsForOrder(knex, "ord_2")).toHaveLength(0)
    expect(await settlePending(knex)).toEqual({
      paid: 0,
      pending: 0,
      ignored: 0,
      refused: 0,
    })
    expect(await ledgerRows()).toHaveLength(0)
  })

  it("a part-delivered multi-parcel order is not a delivered order", async () => {
    await link()
    await seedOrder("ord_3", FRIEND)
    await seedCapture("ord_3")
    await seedShipment("shp_3a", "ord_3")
    await seedShipment("shp_3b", "ord_3")
    await deliverShipment("shp_3a")

    const delivery = await deliveryForOrder(knex, "ord_3")
    expect(delivery.delivered).toBe(false)
    expect(delivery.reason).toMatch(/still outstanding/)

    // The first box's delivery did enqueue a question; the answer is "not yet".
    const out = await settlePending(knex)
    expect(out).toEqual({ paid: 0, pending: 1, ignored: 0, refused: 0 })
    expect(await ledgerRows()).toHaveLength(0)
  })

  it("a RETURNED parcel never becomes a delivered order", async () => {
    await link()
    await seedOrder("ord_4", FRIEND)
    await seedCapture("ord_4")
    await seedShipment("shp_4", "ord_4", "RETURNED")

    expect((await deliveryForOrder(knex, "ord_4")).delivered).toBe(false)
    expect(await ledgerRows()).toHaveLength(0)
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("⛔ DELIVERED is not enough — an unpaid order pays nothing", () => {
  it("a delivered order with no captured payment credits neither side", async () => {
    await link()
    await seedOrder("ord_5", FRIEND)
    const shipment = await seedShipment("shp_5", "ord_5")
    await deliverShipment(shipment)

    expect((await deliveryForOrder(knex, "ord_5")).delivered).toBe(true)
    const payment = await paymentForOrder(knex, "ord_5")
    expect(payment.paid).toBe(false)
    expect(payment.reason).toMatch(/no captured payment/)

    const out = await settlePending(knex)
    expect(out).toEqual({ paid: 0, pending: 1, ignored: 0, refused: 0 })
    expect(await ledgerRows()).toHaveLength(0)

    // The question stays open: a cash-on-delivery capture may still land.
    const [q] = await qualificationsForOrder(knex, "ord_5")
    expect(q.state).toBe("PENDING")
    expect(q.shipment_id).toBe(shipment)
  })

  it("an authorised-but-uncaptured payment is a promise, not money", async () => {
    await link()
    await seedOrder("ord_6", FRIEND)
    // An entry with no capture_id: an adjustment, not cleared money.
    await client.query(
      `INSERT INTO ubid_ledger_entry
         (id, kind, state, seller_id, order_id, currency_code, amount_minor, idempotency_key, reason)
       VALUES ('ule_adj','ADJUSTMENT','AVAILABLE',$1,'ord_6','php',120000,'adj:1','manual')`,
      [SELLER]
    )
    await deliverShipment(await seedShipment("shp_6", "ord_6"))

    expect((await paymentForOrder(knex, "ord_6")).paid).toBe(false)
    expect((await settlePending(knex)).paid).toBe(0)
    expect(await ledgerRows()).toHaveLength(0)
  })

  it("a refunded order is refused for good, not left pending", async () => {
    await link()
    await seedOrder("ord_7", FRIEND)
    await seedCapture("ord_7")
    await seedRefund("ord_7")
    await deliverShipment(await seedShipment("shp_7", "ord_7"))

    const out = await settlePending(knex)
    expect(out).toEqual({ paid: 0, pending: 0, ignored: 0, refused: 1 })
    expect(await ledgerRows()).toHaveLength(0)

    const referral = await referralForReferred(knex, FRIEND)
    expect(referral?.status).toBe("REFUSED")
    expect(referral?.refused_reason).toMatch(/refunded|charged back/)
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("🔒 self, mutual and re-referral are all refused", () => {
  it("refuses a self-referral in code AND in the schema", async () => {
    const code = await ensureInviteCode(knex, REFERRER)
    await expect(
      linkReferral(knex, { code: code.code, referred_customer_id: REFERRER })
    ).rejects.toThrow(ReferralRejected)

    await expect(
      client.query(
        `INSERT INTO ubid_referral (id, referrer_customer_id, referred_customer_id, code)
         VALUES ('ubrf_self', $1, $1, $2)`,
        [REFERRER, code.code]
      )
    ).rejects.toThrow(/ubid_rf_not_self_ck/)
  })

  it("refuses a mutual referral in code AND in the schema", async () => {
    await link(REFERRER, FRIEND)

    const friendCode = await ensureInviteCode(knex, FRIEND)
    await expect(
      linkReferral(knex, { code: friendCode.code, referred_customer_id: REFERRER })
    ).rejects.toThrow(/cannot refer each other/)

    // 🔑 The APPLICATION guard, not only the database backstop. Both refusals
    // carry the same sentence, so matching the message alone cannot tell them
    // apart — and with the pre-check gone the storefront stops receiving a
    // named refusal it can act on and starts receiving a raw constraint error.
    // The named code is the assertion that distinguishes them.
    await expect(
      linkReferral(knex, { code: friendCode.code, referred_customer_id: REFERRER })
    ).rejects.toMatchObject({
      name: "ReferralRejected",
      code: "MUTUAL_REFERRAL",
    })

    // Straight at the table, past every application check.
    await expect(
      client.query(
        `INSERT INTO ubid_referral (id, referrer_customer_id, referred_customer_id, code)
         VALUES ('ubrf_mutual', $1, $2, $3)`,
        [FRIEND, REFERRER, friendCode.code]
      )
    ).rejects.toThrow(/cannot refer each other/)
  })

  it("refuses re-referring an account that already claimed an invite", async () => {
    await link(REFERRER, FRIEND)
    const other = await ensureInviteCode(knex, "cus_other")

    await expect(
      linkReferral(knex, { code: other.code, referred_customer_id: FRIEND })
    ).rejects.toThrow(/already referred/)

    await expect(
      client.query(
        `INSERT INTO ubid_referral (id, referrer_customer_id, referred_customer_id, code)
         VALUES ('ubrf_again', 'cus_other', $1, $2)`,
        [FRIEND, other.code]
      )
    ).rejects.toThrow(/ubid_rf_one_per_referred_uk/)
  })

  it("refuses an existing customer being passed off as a new friend", async () => {
    await seedOrder("ord_old", "cus_regular")
    const code = await ensureInviteCode(knex, REFERRER)

    await expect(
      linkReferral(knex, { code: code.code, referred_customer_id: "cus_regular" })
    ).rejects.toThrow(/already ordered/)
    expect(await referralForReferred(knex, "cus_regular")).toBeNull()
  })

  it("refuses a revoked code, and an unknown one", async () => {
    const code = await ensureInviteCode(knex, REFERRER)
    expect(await revokeInviteCode(knex, code.code)).toBe(true)

    await expect(
      linkReferral(knex, { code: code.code, referred_customer_id: FRIEND })
    ).rejects.toThrow(/no longer live/)
    await expect(
      linkReferral(knex, { code: "AAAAAAAA", referred_customer_id: FRIEND })
    ).rejects.toThrow(/no invite exists/)
  })

  it("a referrer has one live code, however many times they ask", async () => {
    const first = await ensureInviteCode(knex, REFERRER)
    const again = await ensureInviteCode(knex, REFERRER)
    expect(again.code).toBe(first.code)
    expect(CODE_PATTERN.test(first.code)).toBe(true)
  })

  it("reads a code the way a buyer types it, and no further", () => {
    const code = newCode()
    expect(normalizeCode(` ${code.toLowerCase()} `)).toBe(code)
    // A near-miss is not corrected to the nearest real code: that code is
    // somebody's.
    expect(normalizeCode("ABCDEFG")).toBeNull()
    expect(normalizeCode("ABCDEFG0")).toBeNull()
    expect(normalizeCode(undefined)).toBeNull()
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("⛔ only the FIRST order counts", () => {
  it("refuses a later order even when it is paid and delivered", async () => {
    await link()
    // Both orders are placed AFTER the link: "not the first order" is the rule
    // under test here, and the predates guard — which is a different rule with
    // its own test below — must not be the thing that answers.
    await seedOrder("ord_first", FRIEND, { created_at: afterLink(1) })
    await seedOrder("ord_second", FRIEND, { created_at: afterLink(2) })
    await seedCapture("ord_second")
    await deliverShipment(await seedShipment("shp_second", "ord_second"))

    const out = await settlePending(knex)
    expect(out).toEqual({ paid: 0, pending: 0, ignored: 0, refused: 1 })
    expect(await ledgerRows()).toHaveLength(0)

    // The referral stays LINKED: the buyer's genuine first order may still
    // arrive, and it will bring its own queue row.
    expect((await referralForReferred(knex, FRIEND))?.status).toBe("LINKED")
  })

  it("refuses an order placed before the invite was claimed", async () => {
    await seedOrder("ord_pre", FRIEND, { created_at: "2020-01-01T00:00:00Z" })
    // The link is only possible because the order read happens at link time;
    // write the referral past it to test the payout-side guard on its own.
    const code = await ensureInviteCode(knex, REFERRER)
    await client.query(
      `INSERT INTO ubid_referral (id, referrer_customer_id, referred_customer_id, code, linked_at)
       VALUES ('ubrf_pre', $1, $2, $3, now())`,
      [REFERRER, FRIEND, code.code]
    )
    await seedCapture("ord_pre")
    await deliverShipment(await seedShipment("shp_pre", "ord_pre"))

    const out = await settlePending(knex)
    expect(out.refused).toBe(1)
    expect(await ledgerRows()).toHaveLength(0)
    expect((await referralRow("ubrf_pre")).refused_reason).toMatch(/predates/)
  })

  it("a cancelled earlier order does not disqualify the real first one", async () => {
    await link()
    await seedOrder("ord_dead", FRIEND, {
      created_at: "2026-12-01T00:00:00Z",
      canceled_at: "2026-12-02T00:00:00Z",
    })
    const order = await seedOrder("ord_live", FRIEND, {
      created_at: "2026-12-10T00:00:00Z",
    })
    const facts = { id: order, customer_id: FRIEND, created_at: new Date("2026-12-10T00:00:00Z"), canceled: false }
    expect((await isFirstOrder(knex, FRIEND, facts)).first).toBe(true)
  })

  it("🔑 ANOTHER buyer's earlier orders are not this buyer's history", async () => {
    // "First order" is a question about one account. Counting the whole table
    // makes a genuine first order look like a repeat the moment anyone else in
    // the marketplace has ordered before — which, after launch, is everyone —
    // and silently kills the payout for every real referral.
    await link()
    await seedOrder("ord_stranger_1", "cus_stranger", {
      created_at: "2026-11-01T00:00:00Z",
    })
    await seedOrder("ord_stranger_2", "cus_stranger", {
      created_at: "2026-11-02T00:00:00Z",
    })
    const order = await seedOrder("ord_friend_first", FRIEND, {
      created_at: "2026-12-10T00:00:00Z",
    })
    const facts = {
      id: order,
      customer_id: FRIEND,
      created_at: new Date("2026-12-10T00:00:00Z"),
      canceled: false,
    }

    const verdict = await isFirstOrder(knex, FRIEND, facts)
    expect(verdict.earlier).toBe(0)
    expect(verdict.first).toBe(true)

    // Positive control, same table: the stranger's SECOND order is correctly
    // not a first order, so the counter is capable of saying "not first".
    expect(
      await isFirstOrder(knex, "cus_stranger", {
        id: "ord_stranger_2",
        customer_id: "cus_stranger",
        created_at: new Date("2026-11-02T00:00:00Z"),
        canceled: false,
      })
    ).toEqual({ first: false, earlier: 1 })
  })

  it("🔑 an order with NO created_at is not a first order — the gate fails closed", async () => {
    // The "(created_at, id) <" comparison is NULL for every row when the
    // order's own timestamp is missing, so the count comes back 0 and every
    // order looks like a first order. That is the one fail-OPEN on this path:
    // it pays on any order at all. The refusal must be explicit, and
    // `earlier: -1` is how it is marked as "not counted" rather than "counted
    // and found to be none".
    await link()
    await seedOrder("ord_nots", FRIEND, { created_at: "2026-12-10T00:00:00Z" })

    const verdict = await isFirstOrder(knex, FRIEND, {
      id: "ord_nots",
      customer_id: FRIEND,
      created_at: null,
      canceled: false,
    })
    expect(verdict.first).toBe(false)
    expect(verdict.earlier).toBe(-1)
    // Not the "counted, and there were none" answer.
    expect(verdict.earlier).not.toBe(0)
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("⛔ the flag off pays nothing", () => {
  it("credits neither side while the feature is switched off, then pays when it is on", async () => {
    await link()
    await seedOrder("ord_flag", FRIEND)
    await seedCapture("ord_flag")
    await deliverShipment(await seedShipment("shp_flag", "ord_flag"))

    await setFlag(false)
    const off = await settlePending(knex)
    expect(off).toEqual({ paid: 0, pending: 1, ignored: 0, refused: 0 })
    expect(await ledgerRows()).toHaveLength(0)
    expect((await referralForReferred(knex, FRIEND))?.status).toBe("LINKED")

    await setFlag(true)
    const on = await settlePending(knex)
    expect(on.paid).toBe(1)
    expect(await ledgerRows()).toHaveLength(2)
  })

  it("refuses to issue a code or link an account while off", async () => {
    await setFlag(false)
    await expect(ensureInviteCode(knex, REFERRER)).rejects.toThrow(/switched off/)
    await expect(
      linkReferral(knex, { code: "ACDEFGHJ", referred_customer_id: FRIEND })
    ).rejects.toThrow(/switched off/)
  })

  it("refuses a reward size that looks like a slipped decimal point", () => {
    expect(() =>
      rewardsFrom({ key: "referral_invite", enabled: true, config: { referrer_reward_minor: 500_000 } })
    ).toThrow(/ceiling/)
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("🔑 a replay collides", () => {
  const settleOnce = async () => {
    await link()
    await seedOrder("ord_rep", FRIEND)
    await seedCapture("ord_rep")
    const shipment = await seedShipment("shp_rep", "ord_rep")
    await deliverShipment(shipment)
    const [first] = await settleForOrder(knex, "ord_rep")
    return { first, shipment }
  }

  it("pays once and reports every later attempt as a duplicate", async () => {
    const { first, shipment } = await settleOnce()
    expect(first.result).toBe("PAID")

    const [again] = await settleForOrder(knex, "ord_rep")
    const viaShipment = await settleForShipment(knex, shipment)
    const viaDrain = await settlePending(knex)

    expect(again.result).toBe("PAID")
    expect(viaShipment.result).toBe("PAID")
    expect(viaDrain.paid).toBe(0)
    if (again.result === "PAID") {
      expect(again.replayed).toBe(true)
    }

    // The only thing that actually matters: still exactly two entries.
    const rows = await ledgerRows()
    expect(rows).toHaveLength(2)
    expect((await balanceFor(knex, REFERRER, "php")).balance_minor).toBe(
      DEFAULT_REFERRER_MINOR
    )
    expect((await balanceFor(knex, FRIEND, "php")).balance_minor).toBe(
      DEFAULT_REFERRED_MINOR
    )
  })

  it("a redelivered carrier event re-enters DELIVERED without a second queue row", async () => {
    await settleOnce()
    await client.query(
      `UPDATE ubid_shipment SET state = 'DELIVERED', delivered_at = now() WHERE id = 'shp_rep'`
    )
    expect(await qualificationsForOrder(knex, "ord_rep")).toHaveLength(1)
    expect(await ledgerRows()).toHaveLength(2)
  })

  it("🔒 the ledger itself refuses the second grant under the same key", async () => {
    const { first } = await settleOnce()
    if (first.result !== "PAID") throw new Error("expected the control to pay")

    await expect(
      client.query(
        `INSERT INTO ubid_engagement_ledger_entry
           (id, customer_id, amount_minor, currency_code, entry_type, idempotency_key)
         VALUES ('ubeng_dupe', $1, 5000, 'php', 'REFERRAL_REWARD', $2)`,
        [REFERRER, creditKey(first.referral_id, "referrer")]
      )
    ).rejects.toThrow(/idempotency_key/)
  })

  it("the key names the referral and the side, never the order", async () => {
    const { first } = await settleOnce()
    if (first.result !== "PAID") throw new Error("expected the control to pay")
    const keys = (await ledgerRows()).map((r) => r.idempotency_key).sort()
    expect(keys).toEqual([
      `referral:${first.referral_id}:referred`,
      `referral:${first.referral_id}:referrer`,
    ])
    // An order id in the key would give a second qualifying order a second key,
    // and the collision that carries the whole guarantee would never happen.
    expect(keys.join()).not.toMatch(/ord_rep/)
  })

  it("a second delivered order on the same referral credits nothing more", async () => {
    await settleOnce()
    await seedOrder("ord_rep2", FRIEND, { created_at: "2027-01-01T00:00:00Z" })
    await seedCapture("ord_rep2")
    await deliverShipment(await seedShipment("shp_rep2", "ord_rep2"))

    await settlePending(knex)
    expect(await ledgerRows()).toHaveLength(2)
  })
})

// ───────────────────────────────────────────────────────────────────────────
describe("✅ POSITIVE CONTROL — a genuine paid and delivered first order pays both sides", () => {
  it("credits the referrer and the friend the configured amounts, exactly once", async () => {
    const referral = await link()
    await seedOrder("ord_good", FRIEND)
    await seedCapture("ord_good", 250_000)
    const shipment = await seedShipment("shp_good", "ord_good")

    // Before delivery: paid, and still owed nothing.
    expect((await paymentForOrder(knex, "ord_good")).paid).toBe(true)
    expect(await ledgerRows()).toHaveLength(0)

    // The delivery is what starts it, and it enqueues itself.
    await deliverShipment(shipment, "2026-12-24T09:15:00Z")
    const [q] = await qualificationsForOrder(knex, "ord_good")
    expect(q.state).toBe("PENDING")
    expect(q.order_id).toBe("ord_good")

    const out = await settleForShipment(knex, shipment)
    expect(out.result).toBe("PAID")
    if (out.result !== "PAID") throw new Error("the control did not pay")
    expect(out.referral_id).toBe(referral.id)
    expect(out.replayed).toBe(false)
    expect(out.referrer.amount_minor).toBe(DEFAULT_REFERRER_MINOR)
    expect(out.referred.amount_minor).toBe(DEFAULT_REFERRED_MINOR)
    expect(out.currency_code).toBe("php")

    // Both balances, in integer centavos.
    expect(await balanceFor(knex, REFERRER, "php")).toMatchObject({
      balance_minor: DEFAULT_REFERRER_MINOR,
      entry_count: 1,
    })
    expect(await balanceFor(knex, FRIEND, "php")).toMatchObject({
      balance_minor: DEFAULT_REFERRED_MINOR,
      entry_count: 1,
    })

    // Both entries are REFERRAL_REWARD credits pointing back at the referral.
    const rows = await ledgerRows()
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.entry_type).toBe("REFERRAL_REWARD")
      expect(Number(row.amount_minor)).toBeGreaterThan(0)
      expect(row.ref_type).toBe("referral")
      expect(row.ref_id).toBe(referral.id)
      expect(row.currency_code).toBe("php")
    }

    // The referral records WHY it paid, so the payment is auditable later.
    const paid = await referralRow(referral.id)
    expect(paid.status).toBe("PAID")
    expect(paid.qualifying_order_id).toBe("ord_good")
    expect(paid.qualifying_shipment_id).toBe(shipment)
    expect(Number(paid.reward_referrer_minor)).toBe(DEFAULT_REFERRER_MINOR)
    expect(Number(paid.reward_referred_minor)).toBe(DEFAULT_REFERRED_MINOR)
    expect(paid.paid_at).not.toBeNull()

    const [settled] = await qualificationsForOrder(knex, "ord_good")
    expect(settled.state).toBe("SETTLED")
    expect(settled.settled_at).not.toBeNull()
  })

  it("pays the amounts the owner configured, not the defaults", async () => {
    await setFlag(true, {
      referrer_reward_minor: 7_500,
      referred_reward_minor: 2_500,
      currency_code: "php",
    })
    await link()
    await seedOrder("ord_cfg", FRIEND)
    await seedCapture("ord_cfg")
    await deliverShipment(await seedShipment("shp_cfg", "ord_cfg"))

    const out = await settlePending(knex)
    expect(out.paid).toBe(1)
    expect((await balanceFor(knex, REFERRER, "php")).balance_minor).toBe(7_500)
    expect((await balanceFor(knex, FRIEND, "php")).balance_minor).toBe(2_500)
  })

  it("a delivery for a buyer nobody referred is ignored, not paid", async () => {
    await seedOrder("ord_stranger", "cus_stranger")
    await seedCapture("ord_stranger")
    await deliverShipment(await seedShipment("shp_stranger", "ord_stranger"))

    const out = await settlePending(knex)
    expect(out).toEqual({ paid: 0, pending: 0, ignored: 1, refused: 0 })
    expect(await ledgerRows()).toHaveLength(0)
  })

  it("🔒 a paid referral stays paid even after the feature is switched off", async () => {
    await link()
    await seedOrder("ord_keep", FRIEND)
    await seedCapture("ord_keep")
    await deliverShipment(await seedShipment("shp_keep", "ord_keep"))
    expect((await settlePending(knex)).paid).toBe(1)

    await setFlag(false)
    const again = await settleForOrder(knex, "ord_keep")
    expect(again[0].result).toBe("PAID")
    expect(await ledgerRows()).toHaveLength(2)

    // And the database refuses to walk a paid referral back.
    await expect(
      client.query(`UPDATE ubid_referral SET status = 'LINKED' WHERE referred_customer_id = $1`, [
        FRIEND,
      ])
    ).rejects.toThrow(/is PAID/)
  })
})
