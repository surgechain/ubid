import crypto from "crypto"

import { CouponRejected } from "./errors"
import type { CouponSpec, SqlRunner } from "./types"

/**
 * The mapping from a uBid reward to a Medusa promotion.
 *
 * ⛔ THE POINT OF THIS FILE IS THAT THERE IS NO SECOND DISCOUNT SYSTEM. Every
 * term of the coupon is expressed with the promotion module's own columns and
 * its own enum values, so the thing that decides whether a coupon applies to a
 * cart, by how much, and whether it has expired is Medusa's promotion engine
 * and not us:
 *
 *   percentage or fixed  → promotion_application_method.type ∈ (percentage, fixed)
 *   the amount           → promotion_application_method.value
 *   whole-order discount → target_type 'order', allocation 'across'
 *   minimum spend        → promotion_rule(attribute 'item_total', operator 'gte')
 *                          with the threshold in promotion_rule_value.value,
 *                          joined through promotion_promotion_rule
 *   7-day expiry         → promotion_campaign.starts_at / ends_at
 *   single use           → promotion."limit" = 1, counted in promotion."used"
 *
 * `item_total` is the cart-root attribute the module resolves against the
 * compute-action context (not `cart.total`, not `items.total`), and the rule
 * value is text there because the module compares it with BigNumber maths.
 *
 * UNITS: the module compares its rule values and applies its fixed amounts in
 * whatever unit the cart totals carry, which in this deployment is the same
 * integer minor unit uBid reasons in everywhere else. So the number written to
 * the module is the integer held in the grant — no conversion, and nothing that
 * could silently become a hundredth of itself.
 */

/** The slice of `IPromotionModuleService` a coupon needs. */
export interface PromotionWriter {
  createCoupon: (input: PromotionInput) => Promise<{
    promotion_id: string
    campaign_id: string
    /** Read back from the campaign, so the caller never trusts its own request. */
    ends_at: Date
  }>
}

export interface PromotionInput {
  code: string
  type: "standard"
  status: "active"
  is_automatic: false
  /** Single use, enforced by the module. */
  limit: 1
  application_method: {
    type: "percentage" | "fixed"
    target_type: "order"
    allocation: "across"
    /** Percent (12.5 for 12.5%) or an amount in cart units. */
    value: string
    currency_code?: string
  }
  rules: Array<{
    attribute: "item_total"
    operator: "gte"
    values: string[]
  }>
  campaign: {
    name: string
    campaign_identifier: string
    starts_at: Date
    ends_at: Date
  }
}

export const DEFAULT_EXPIRY_DAYS = 7

/**
 * A timestamp column as a Date, without losing its milliseconds.
 *
 * `pg` already hands back a Date for a timestamptz, and `new Date(String(d))`
 * round-trips that Date through a textual form which has no milliseconds field
 * at all — so a campaign ending at `…:05.998Z` reads back as `…:05.000Z`. The
 * wallet's countdown and the cart's liveness check must be reading the same
 * instant down to the millisecond, or the two can disagree about a coupon in
 * its final second. So a value that is already a Date is passed through
 * untouched, and only a textual timestamp is parsed.
 */
export const timestampFrom = (value: unknown): Date =>
  value instanceof Date ? value : new Date(String(value))

const CODE_SECRET_ENV = "UBID_COUPON_CODE_SECRET"
const PEPPER_ENV = "UBID_ENGAGEMENT_HASH_PEPPER"

/** Crockford base32, minus the letters that get misread off a screen. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

/**
 * A coupon code derived from the idempotency key.
 *
 * Deterministic, so the same reward replayed produces the same code and
 * collides on Medusa's unique code index instead of issuing a second coupon —
 * the idempotency guarantee holds at the promotion layer as well as ours.
 *
 * Keyed, because a promotion code is a bearer token to Medusa's cart: anyone
 * who can guess one can apply it. A code derived from a plain digest of a
 * predictable key ("spin:ubspin_…") would be guessable by anyone who could
 * guess the spin id. 80 bits of HMAC is not.
 *
 * Fails closed when no secret is configured. Issuing a guessable coupon is
 * worse than issuing none.
 */
export const codeFor = (
  idempotency_key: string,
  secret: string | undefined = process.env[CODE_SECRET_ENV] ?? process.env[PEPPER_ENV]
): string => {
  if (!idempotency_key) throw new CouponRejected("a coupon needs an idempotency key")
  if (!secret || secret.length < 16) {
    throw new CouponRejected(
      `${CODE_SECRET_ENV} (or ${PEPPER_ENV}) must be set to at least 16 characters before coupons can be issued`
    )
  }
  const digest = crypto.createHmac("sha256", secret).update(`coupon:${idempotency_key}`).digest()
  let out = ""
  for (let i = 0; i < 16; i++) {
    out += ALPHABET[digest[i] % ALPHABET.length]
  }
  return `UBID-${out}`
}

/** The campaign identifier, from the same key, for the same reason. */
export const campaignIdentifierFor = (code: string): string => `ubid-reward-${code.toLowerCase()}`

/** 1000 bps → "10", 1250 bps → "12.5". Exact; never a binary float string. */
export const percentFromBps = (bps: number): string => {
  const whole = Math.trunc(bps / 100)
  const frac = bps % 100
  if (frac === 0) return String(whole)
  const padded = String(frac).padStart(2, "0").replace(/0$/, "")
  return `${whole}.${padded}`
}

export const validateSpec = (spec: CouponSpec): void => {
  if (!spec.customer_id) throw new CouponRejected("a coupon needs a customer")
  if (!spec.idempotency_key) throw new CouponRejected("a coupon needs an idempotency key")
  if (!Number.isSafeInteger(spec.min_spend_minor) || spec.min_spend_minor < 0) {
    throw new CouponRejected(
      `minimum spend must be a non-negative integer in minor units, got ${String(spec.min_spend_minor)}`
    )
  }
  if (spec.currency_code != null && !/^[a-z]{3}$/.test(spec.currency_code)) {
    throw new CouponRejected(
      `currency must be three lowercase letters, got ${spec.currency_code}`
    )
  }
  if (spec.discount_type === "PERCENT") {
    const bps = spec.percent_bps
    if (!Number.isSafeInteger(bps ?? NaN) || (bps as number) < 1 || (bps as number) > 10000) {
      throw new CouponRejected(
        `a percentage coupon needs basis points in 1..10000, got ${String(bps)}`
      )
    }
    if (spec.fixed_minor != null) {
      throw new CouponRejected("a percentage coupon cannot also carry a fixed amount")
    }
  } else if (spec.discount_type === "FIXED") {
    const amount = spec.fixed_minor
    if (!Number.isSafeInteger(amount ?? NaN) || (amount as number) <= 0) {
      throw new CouponRejected(
        `a fixed coupon needs a positive integer amount in minor units, got ${String(amount)}`
      )
    }
    if (!spec.currency_code) {
      throw new CouponRejected("a fixed coupon needs a currency")
    }
    if (spec.percent_bps != null) {
      throw new CouponRejected("a fixed coupon cannot also carry a percentage")
    }
  } else {
    throw new CouponRejected(`unknown discount type ${String(spec.discount_type)}`)
  }
}

/**
 * Build the promotion the module will create.
 *
 * One function, used by both writers below, so the shape of a uBid coupon is
 * defined exactly once no matter which path creates it.
 */
export const promotionInputFor = (
  spec: CouponSpec,
  opts: { now: Date; expiry_days?: number; code?: string }
): PromotionInput => {
  validateSpec(spec)
  const days = opts.expiry_days ?? DEFAULT_EXPIRY_DAYS
  if (!Number.isSafeInteger(days) || days < 1) {
    throw new CouponRejected(`expiry must be a whole number of days, got ${String(days)}`)
  }
  const code = opts.code ?? codeFor(spec.idempotency_key)
  const starts_at = opts.now
  const ends_at = new Date(opts.now.getTime() + days * 86_400_000)

  const isPercent = spec.discount_type === "PERCENT"
  return {
    code,
    type: "standard",
    status: "active",
    is_automatic: false,
    limit: 1,
    application_method: {
      type: isPercent ? "percentage" : "fixed",
      target_type: "order",
      allocation: "across",
      value: isPercent
        ? percentFromBps(spec.percent_bps as number)
        : String(spec.fixed_minor as number),
      ...(isPercent
        ? spec.currency_code
          ? { currency_code: spec.currency_code }
          : {}
        : { currency_code: spec.currency_code as string }),
    },
    // A zero minimum is no rule at all rather than `item_total >= 0`, which
    // would be a condition that reads as a condition and constrains nothing.
    rules:
      spec.min_spend_minor > 0
        ? [
            {
              attribute: "item_total",
              operator: "gte",
              values: [String(spec.min_spend_minor)],
            },
          ]
        : [],
    campaign: {
      name: `uBid reward ${code}`,
      campaign_identifier: campaignIdentifierFor(code),
      starts_at,
      ends_at,
    },
  }
}

/**
 * The production writer: Medusa's promotion module service.
 *
 * `service` is the container's `Modules.PROMOTION`. Typed structurally rather
 * than against `IPromotionModuleService` so this file does not drag the module's
 * type graph into a library that is otherwise plain SQL.
 */
export interface MedusaPromotionService {
  createPromotions: (
    data: Array<Record<string, unknown>>
  ) => Promise<Array<{ id: string; campaign_id?: string | null; campaign?: { id: string; ends_at?: string | Date | null } | null }>>
  listPromotions: (
    filters: Record<string, unknown>,
    config?: Record<string, unknown>
  ) => Promise<Array<{ id: string; campaign_id?: string | null; campaign?: { id: string; ends_at?: string | Date | null } | null }>>
}

export const medusaPromotionWriter = (
  service: MedusaPromotionService
): PromotionWriter => ({
  createCoupon: async (input) => {
    const existing = await service.listPromotions(
      { code: [input.code] },
      { relations: ["campaign"] }
    )
    const found = existing[0]
      ? existing[0]
      : (
          await service.createPromotions([
            {
              code: input.code,
              type: input.type,
              status: input.status,
              is_automatic: input.is_automatic,
              limit: input.limit,
              application_method: input.application_method,
              rules: input.rules,
              campaign: input.campaign,
            },
          ])
        )[0]

    if (!found) {
      throw new CouponRejected(`the promotion module did not return a promotion for ${input.code}`)
    }
    const campaign_id = found.campaign?.id ?? found.campaign_id ?? null
    const ends_at = found.campaign?.ends_at ?? null
    if (!campaign_id || !ends_at) {
      throw new CouponRejected(
        `promotion ${found.id} came back without a campaign window, so it has no real expiry`
      )
    }
    return {
      promotion_id: found.id,
      campaign_id,
      ends_at: timestampFrom(ends_at),
    }
  },
})

const newId = (prefix: string) => `${prefix}_${crypto.randomBytes(12).toString("hex")}`

/**
 * The SQL writer: the same promotion, written into the promotion module's own
 * tables.
 *
 * Why this exists at all: a coupon has to be issuable from a path with no HTTP
 * container — a subscriber, a backfill, a migration-time repair — and that is
 * where the module service is not resolvable. It writes NOTHING of its own
 * invention: the same table names, the same enum values and the same
 * constraints the module ships, built from the same `promotionInputFor` as the
 * service path, so the two cannot describe different coupons. It is also what
 * the database tests exercise, which is how the mapping gets checked against
 * the module's real CHECK constraints rather than against a mock.
 *
 * ⛔ Admin-authored promotions still go through `createPromotionsWorkflow`, with
 * its seller links and its promotion-cost row. This writer is for rewards.
 */
export const sqlPromotionWriter = (knex: SqlRunner): PromotionWriter => ({
  createCoupon: async (input) => {
    if (input.rules.length > 1) {
      // `promotionInputFor` emits at most one rule (the minimum spend). The
      // single-statement write below assumes that; refusing is better than
      // silently writing the first rule and dropping the rest.
      throw new CouponRejected("a reward coupon carries at most one rule")
    }

    // Idempotent on the module's own unique code index: a replay finds the row
    // it already wrote instead of writing a second one.
    const found = await existingPromotion(knex, input.code)
    if (found) return found

    const rule = input.rules[0] ?? null

    try {
      // 🔑 ONE STATEMENT. The campaign, the promotion, its application method
      // and its minimum-spend rule are written by a single CTE chain, so they
      // land together or not at all. Separate statements on a pooled
      // connection cannot be wrapped in a transaction safely, and a promotion
      // that exists without its application method is a coupon that discounts
      // nothing while looking valid.
      const { rows } = await knex.raw(
        `WITH c AS (
           INSERT INTO promotion_campaign
             (id, name, campaign_identifier, starts_at, ends_at)
           VALUES (:campaign_id, :campaign_name, :campaign_ident,
                   CAST(:starts_at AS timestamptz), CAST(:ends_at AS timestamptz))
           RETURNING id, ends_at
         ), p AS (
           INSERT INTO promotion
             (id, code, campaign_id, is_automatic, type, status, "limit", "used")
           SELECT :promotion_id, :code, c.id, :is_automatic, :type, :status, :use_limit, 0
             FROM c
           RETURNING id
         ), am AS (
           INSERT INTO promotion_application_method
             (id, value, raw_value, currency_code, type, target_type, allocation, promotion_id)
           SELECT :method_id, CAST(:value AS numeric), CAST(:raw_value AS jsonb),
                  :method_currency, :method_type, :target_type, :allocation, p.id
             FROM p
           RETURNING id
         ), r AS (
           INSERT INTO promotion_rule (id, description, attribute, operator)
           SELECT :rule_id, :rule_desc, :rule_attribute, :rule_operator
            -- Cast, because an untyped parameter in a WHERE clause has no
            -- column to infer its type from.
            WHERE CAST(:rule_attribute AS text) IS NOT NULL
           RETURNING id
         ), rv AS (
           INSERT INTO promotion_rule_value (id, promotion_rule_id, value)
           SELECT :rule_value_id, r.id, :rule_value FROM r
           RETURNING id
         ), ppr AS (
           INSERT INTO promotion_promotion_rule (promotion_id, promotion_rule_id)
           SELECT p.id, r.id FROM p CROSS JOIN r
           RETURNING promotion_id
         )
         SELECT c.id AS campaign_id, c.ends_at,
                (SELECT id FROM p) AS promotion_id,
                (SELECT count(*) FROM am) AS methods,
                (SELECT count(*) FROM ppr) AS rules
           FROM c`,
        {
          campaign_id: newId("procamp"),
          campaign_name: input.campaign.name,
          campaign_ident: input.campaign.campaign_identifier,
          starts_at: input.campaign.starts_at.toISOString(),
          ends_at: input.campaign.ends_at.toISOString(),
          promotion_id: newId("promo"),
          code: input.code,
          is_automatic: input.is_automatic,
          type: input.type,
          status: input.status,
          use_limit: input.limit,
          method_id: newId("proappmet"),
          value: input.application_method.value,
          // The module keeps a BigNumber envelope beside the numeric column; an
          // absent one is what makes a value read back as null through the ORM.
          raw_value: JSON.stringify({
            value: input.application_method.value,
            precision: 20,
          }),
          method_currency: input.application_method.currency_code ?? null,
          method_type: input.application_method.type,
          target_type: input.application_method.target_type,
          allocation: input.application_method.allocation,
          rule_id: rule ? newId("prorul") : null,
          rule_desc: rule ? `minimum spend for ${input.code}` : null,
          rule_attribute: rule ? rule.attribute : null,
          rule_operator: rule ? rule.operator : null,
          rule_value_id: rule ? newId("prorulval") : null,
          rule_value: rule ? rule.values[0] : null,
        }
      )

      const row = rows[0]
      if (!row?.promotion_id || !row?.ends_at) {
        throw new CouponRejected(`promotion ${input.code} was not written`)
      }
      if (Number(row.methods) !== 1) {
        throw new CouponRejected(`promotion ${input.code} was written without its application method`)
      }
      if (Number(row.rules) !== (rule ? 1 : 0)) {
        throw new CouponRejected(`promotion ${input.code} was written without its minimum-spend rule`)
      }
      return {
        promotion_id: String(row.promotion_id),
        campaign_id: String(row.campaign_id),
        ends_at: timestampFrom(row.ends_at),
      }
    } catch (e) {
      // A concurrent caller derived the same code from the same idempotency key
      // and won. Their statement has committed by the time ours is refused, so
      // the row is there to be read — which is the idempotency guarantee
      // arriving from Medusa's unique code index rather than from our table.
      const raced = await existingPromotion(knex, input.code).catch(() => null)
      if (raced) return raced
      throw e
    }
  },
})

const existingPromotion = async (
  knex: SqlRunner,
  code: string
): Promise<{ promotion_id: string; campaign_id: string; ends_at: Date } | null> => {
  const { rows } = await knex.raw(
    `SELECT p.id AS promotion_id, p.campaign_id, c.ends_at
       FROM promotion p
       LEFT JOIN promotion_campaign c ON c.id = p.campaign_id AND c.deleted_at IS NULL
      WHERE p.code = :code AND p.deleted_at IS NULL`,
    { code }
  )
  const row = rows[0]
  if (!row) return null
  if (!row.campaign_id || !row.ends_at) {
    throw new CouponRejected(
      `promotion ${String(row.promotion_id)} has no campaign window, so it has no real expiry`
    )
  }
  return {
    promotion_id: String(row.promotion_id),
    campaign_id: String(row.campaign_id),
    ends_at: timestampFrom(row.ends_at),
  }
}
