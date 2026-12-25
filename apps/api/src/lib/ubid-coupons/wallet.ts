import { configInt, flagFor } from "../ubid-engagement/flags"

import { CouponNotApplicable } from "./errors"
import { timestampFrom } from "./promotions"
import type {
  Applicability,
  CouponSource,
  CouponStatus,
  DiscountKind,
  SqlRunner,
  Wallet,
  WalletCoupon,
} from "./types"

/**
 * The coupon wallet: active, used and expiring coupons for one customer.
 *
 * 🔑 EVERY COUNTDOWN COMES FROM THE REAL EXPIRY. `expires_at` is
 * `promotion_campaign.ends_at` — the same row Medusa's promotion engine checks
 * when a cart tries to use the coupon — and `seconds_remaining` is that row
 * minus the server's clock, computed in the query at read time. There is no
 * stored duration, no "7 days" written down at issue time and no cached
 * deadline. A stored duration is how a timer keeps counting after the thing it
 * counts toward has died, and it is also exactly what a fabricated countdown
 * looks like.
 *
 * 🔑 THE LIVENESS TEST IS MEDUSA'S OWN: active status, not soft-deleted, inside
 * the campaign window, under the usage limit. It is the predicate the promotion
 * module's own service query uses, so a coupon this wallet calls ACTIVE is a
 * coupon a cart will accept, and one it calls EXPIRED is one a cart will refuse.
 * Two different answers to "can I use this?" is a support ticket by design.
 *
 * Fails closed: the `coupon_wallet` flag off, missing, or unreadable returns an
 * empty wallet, and so does a promotion module that cannot be read. An empty
 * wallet is a true answer; a coupon shown that cannot be applied is not.
 */

export const EXPIRING_WITHIN_HOURS = 48

/**
 * The columns the wallet reads, and the liveness predicate it shares with the
 * promotion module. Written once because the wallet read, the applicability
 * check and the redemption guard must agree about what "live" means.
 */
const COUPON_SELECT = `
  SELECT g.id                AS grant_id,
         g.customer_id,
         g.promotion_code,
         g.discount_type,
         g.percent_bps,
         g.fixed_minor,
         g.currency_code,
         g.min_spend_minor,
         g.source_type,
         g.created_at,
         g.redeemed_at,
         g.revoked_at,
         p.status            AS promotion_status,
         p."limit"           AS use_limit,
         p."used"            AS use_count,
         c.starts_at,
         c.ends_at,
         now()               AS server_now,
         -- 🔑 The countdown, from the campaign's real ends_at. Clamped at zero
         -- so an expired coupon counts down to nothing rather than upward.
         CASE WHEN c.ends_at IS NULL THEN NULL
              ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (c.ends_at - now()))))
         END                 AS seconds_remaining,
         -- The minimum spend AS IT STANDS ON THE PROMOTION RULE, not the copy
         -- mirrored into the grant. The rule is what a cart is judged against.
         (SELECT max(prv.value::numeric)
            FROM promotion_promotion_rule ppr
            JOIN promotion_rule pr
              ON pr.id = ppr.promotion_rule_id AND pr.deleted_at IS NULL
            JOIN promotion_rule_value prv
              ON prv.promotion_rule_id = pr.id AND prv.deleted_at IS NULL
           WHERE ppr.promotion_id = p.id
             AND pr.attribute = 'item_total'
             AND pr.operator  = 'gte'
             AND prv.value ~ '^[0-9]+$') AS rule_min_spend,
         -- Medusa's own liveness test, restated so one query answers it.
         (p.status = 'active'
          AND (p."limit" IS NULL OR p."used" < p."limit")
          AND (p.campaign_id IS NULL
               OR (c.id IS NOT NULL
                   AND (c.starts_at IS NULL OR c.starts_at <= now())
                   AND (c.ends_at   IS NULL OR c.ends_at   >  now())))) AS live
    FROM ubid_coupon_grant g
    JOIN promotion p
      ON p.id = g.promotion_id AND p.deleted_at IS NULL
    LEFT JOIN promotion_campaign c
      ON c.id = p.campaign_id AND c.deleted_at IS NULL
`

interface CouponRow extends Record<string, unknown> {}

const toCoupon = (row: CouponRow, expiring_within_seconds: number): WalletCoupon => {
  const redeemed_at = row.redeemed_at === null ? null : timestampFrom(row.redeemed_at)
  const revoked_at = row.revoked_at === null ? null : timestampFrom(row.revoked_at)
  const live = row.live === true
  const seconds =
    row.seconds_remaining === null || row.seconds_remaining === undefined
      ? null
      : Number(row.seconds_remaining)

  let status: CouponStatus
  if (revoked_at) {
    status = "REVOKED"
  } else if (redeemed_at) {
    status = "USED"
  } else if (!live) {
    // Past its campaign window, switched off, or used up. All three mean the
    // same thing to a buyer: it cannot be applied any more.
    status = "EXPIRED"
  } else if (seconds !== null && seconds <= expiring_within_seconds) {
    status = "EXPIRING"
  } else {
    status = "ACTIVE"
  }

  const ruleMin = row.rule_min_spend
  return {
    grant_id: String(row.grant_id),
    code: String(row.promotion_code ?? ""),
    discount_type: String(row.discount_type) as DiscountKind,
    percent_bps: row.percent_bps === null ? null : Number(row.percent_bps),
    fixed_minor: row.fixed_minor === null ? null : Number(row.fixed_minor),
    currency_code: row.currency_code === null ? null : String(row.currency_code),
    min_spend_minor:
      ruleMin === null || ruleMin === undefined ? Number(row.min_spend_minor) : Number(ruleMin),
    status,
    expires_at: row.ends_at === null ? null : timestampFrom(row.ends_at).toISOString(),
    seconds_remaining: seconds,
    source_type: String(row.source_type) as CouponSource,
    granted_at: timestampFrom(row.created_at).toISOString(),
    redeemed_at: redeemed_at ? redeemed_at.toISOString() : null,
  }
}

export const walletFor = async (
  knex: SqlRunner,
  customer_id: string
): Promise<Wallet> => {
  const now = new Date()
  const empty: Wallet = {
    customer_id,
    server_now: now.toISOString(),
    active: [],
    expiring: [],
    used: [],
    expired: [],
  }
  if (!customer_id) return empty

  // The kill switch, read before any table is touched. Off means an empty
  // wallet, indistinguishable from a customer who has won nothing.
  const flag = await flagFor(knex, "coupon_wallet")
  if (!flag.enabled) return empty

  const hours = configInt(flag, "expiring_within_hours", EXPIRING_WITHIN_HOURS)
  const expiring_within_seconds = hours * 3600

  let rows: CouponRow[]
  try {
    const result = await knex.raw(
      `${COUPON_SELECT}
        WHERE g.customer_id = :c AND g.promotion_id IS NOT NULL
        ORDER BY c.ends_at ASC NULLS LAST, g.created_at DESC`,
      { c: customer_id }
    )
    rows = result.rows
  } catch {
    // Show nothing rather than a wallet we cannot stand behind.
    return empty
  }

  const wallet: Wallet = { ...empty, server_now: new Date().toISOString() }
  if (rows[0]?.server_now) {
    wallet.server_now = timestampFrom(rows[0].server_now).toISOString()
  }

  for (const row of rows) {
    const coupon = toCoupon(row, expiring_within_seconds)
    switch (coupon.status) {
      case "ACTIVE":
        wallet.active.push(coupon)
        break
      case "EXPIRING":
        // Expiring coupons are STILL ACTIVE. Listing them only under `expiring`
        // would make the wallet's own count of usable coupons wrong.
        wallet.active.push(coupon)
        wallet.expiring.push(coupon)
        break
      case "USED":
        wallet.used.push(coupon)
        break
      default:
        wallet.expired.push(coupon)
        break
    }
  }

  return wallet
}

/**
 * Can this customer apply this coupon to a cart of this size, right now?
 *
 * ⛔ AN EXPIRED COUPON IS NEVER APPLICABLE, and that is decided from the real
 * campaign window in the same query that reads the coupon — not from a cached
 * status, and not from a duration recorded when the coupon was issued.
 *
 * `item_total_minor` is the cart subtotal in minor units, the same attribute
 * (`item_total`) the promotion rule is written against, so this answer and
 * Medusa's answer are computed from the same number.
 */
export const couponApplicable = async (
  knex: SqlRunner,
  args: {
    customer_id: string
    code: string
    item_total_minor?: number | null
    /**
     * Skip the minimum-spend condition. Only for redemption, where Medusa has
     * already enforced the rule against the real cart and there is no subtotal
     * left to re-check. Never for the storefront's "can I apply this?".
     */
    skip_min_spend?: boolean
  }
): Promise<Applicability> => {
  const refuse = (reason: string, coupon: WalletCoupon | null = null): Applicability => ({
    applicable: false,
    reason,
    coupon,
  })

  if (!args.code) return refuse("No coupon code was given.")
  if (!args.customer_id) return refuse("Sign in to use a coupon.")

  let rows: CouponRow[]
  try {
    const result = await knex.raw(
      `${COUPON_SELECT} WHERE g.promotion_code = :code`,
      { code: args.code }
    )
    rows = result.rows
  } catch {
    return refuse("This coupon cannot be checked right now.")
  }

  const row = rows[0]
  if (!row) {
    return refuse("That coupon code is not recognised.")
  }
  // Deliberately the same sentence as an unknown code: telling a stranger that
  // a code exists but is not theirs is how a code gets hunted for.
  if (String(row.customer_id) !== args.customer_id) {
    return refuse("That coupon code is not recognised.")
  }

  // The expiring window does not matter here; only live-or-not does.
  const coupon = toCoupon(row, 0)

  if (coupon.status === "REVOKED") {
    return refuse("This coupon is no longer valid.", coupon)
  }
  if (coupon.status === "USED") {
    return refuse("This coupon has already been used.", coupon)
  }
  if (coupon.status === "EXPIRED") {
    return refuse(
      coupon.expires_at
        ? `This coupon expired on ${coupon.expires_at.slice(0, 10)}.`
        : "This coupon is no longer valid.",
      coupon
    )
  }

  const total = args.item_total_minor
  if (coupon.min_spend_minor > 0 && !args.skip_min_spend) {
    if (total === null || total === undefined) {
      // Cannot establish the subtotal, so cannot establish the condition. Fail
      // closed: a coupon shown as applicable that the cart then refuses is
      // worse than one withheld for a moment.
      return refuse("The cart total could not be checked.", coupon)
    }
    if (total < coupon.min_spend_minor) {
      return refuse(
        `This coupon needs a minimum spend of ${coupon.min_spend_minor} ${(coupon.currency_code ?? "").toUpperCase()}`.trim() + ".",
        coupon
      )
    }
  }

  return { applicable: true, reason: null, coupon }
}

/**
 * Mark a coupon used.
 *
 * The WHERE clause refuses a second redemption and the database trigger refuses
 * an expired one — `ubid_coupon_grant_guard` re-runs the liveness test on the
 * row being updated, so no code path anywhere can record an expired coupon as
 * redeemed, including this one if it were wrong.
 *
 * Runs as its own statement on purpose: the trigger RAISEs, which would abort a
 * surrounding transaction, and "the coupon expired" must not take a checkout
 * down with it.
 */
export const redeemCoupon = async (
  knex: SqlRunner,
  args: { customer_id: string; code: string }
): Promise<{ redeemed: boolean; reason: string | null }> => {
  // The minimum spend is deliberately not re-checked here: there is no cart at
  // this point, and Medusa already enforced the rule against the real one when
  // the promotion was applied. Expiry, revocation and prior use ARE checked,
  // and the database re-checks expiry underneath regardless.
  const check = await couponApplicable(knex, {
    customer_id: args.customer_id,
    code: args.code,
    skip_min_spend: true,
  })
  if (!check.applicable) {
    return { redeemed: false, reason: check.reason }
  }

  try {
    const { rows } = await knex.raw(
      `UPDATE ubid_coupon_grant
          SET redeemed_at = now()
        WHERE promotion_code = :code
          AND customer_id = :c
          AND redeemed_at IS NULL
          AND revoked_at IS NULL
        RETURNING id`,
      { code: args.code, c: args.customer_id }
    )
    if (rows.length === 0) {
      return { redeemed: false, reason: "This coupon has already been used." }
    }
    return { redeemed: true, reason: null }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    if (/expired or is no longer active/.test(message)) {
      throw new CouponNotApplicable(args.code, "This coupon has expired.")
    }
    throw e
  }
}
