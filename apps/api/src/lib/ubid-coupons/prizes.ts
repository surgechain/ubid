import { flagFor } from "../ubid-engagement/flags"

import { CouponRejected } from "./errors"
import { issueCoupon } from "./issue"
import type { PromotionWriter } from "./promotions"
import type { CouponSpec, IssuedCoupon, SqlRunner } from "./types"

/**
 * Turning a won prize into a real coupon.
 *
 * `ubid_engagement_prize.promotion_code` names a TEMPLATE in
 * `ubid_coupon_template`, not a shared promotion code. A shared code could not
 * carry a per-winner 7-day expiry, and a shared code with `limit = 1` would let
 * the first winner spend everyone else's prize. So the win reads the template
 * and the winner gets their own promotion.
 *
 * 🔑 IDEMPOTENT ON THE SPIN. The key is `spin:<spin_id>`, the same shape the
 * rewards ledger uses for a credit prize, so a retried request — a lost
 * response, a double-tapped button, a subscriber replayed — finds the coupon it
 * already issued rather than issuing a second one.
 *
 * ⛔ No purchase, no order and no payment is read anywhere on this path. The
 * template's `min_spend_minor` is a term of the discount the coupon carries,
 * enforced by Medusa when the coupon is SPENT; it is not a condition on winning.
 */

export interface CouponTemplate {
  code: string
  label: string
  discount_type: "PERCENT" | "FIXED"
  percent_bps: number | null
  fixed_minor: number | null
  currency_code: string | null
  min_spend_minor: number
  expiry_days: number
  enabled: boolean
}

export const templateFor = async (
  knex: SqlRunner,
  code: string
): Promise<CouponTemplate | null> => {
  const { rows } = await knex.raw(
    `SELECT code, label, discount_type, percent_bps, fixed_minor, currency_code,
            min_spend_minor, expiry_days, enabled
       FROM ubid_coupon_template WHERE code = :code`,
    { code }
  )
  const row = rows[0]
  if (!row) return null
  return {
    code: String(row.code),
    label: String(row.label),
    discount_type: String(row.discount_type) as CouponTemplate["discount_type"],
    percent_bps: row.percent_bps === null ? null : Number(row.percent_bps),
    fixed_minor: row.fixed_minor === null ? null : Number(row.fixed_minor),
    currency_code: row.currency_code === null ? null : String(row.currency_code),
    min_spend_minor: Number(row.min_spend_minor),
    expiry_days: Number(row.expiry_days),
    enabled: row.enabled === true,
  }
}

export const specFromTemplate = (
  template: CouponTemplate,
  args: { customer_id: string; source_type: CouponSpec["source_type"]; source_id: string }
): CouponSpec => ({
  customer_id: args.customer_id,
  discount_type: template.discount_type,
  percent_bps: template.percent_bps,
  fixed_minor: template.fixed_minor,
  currency_code: template.currency_code,
  min_spend_minor: template.min_spend_minor,
  source_type: args.source_type,
  source_id: args.source_id,
  idempotency_key: `${args.source_type.toLowerCase()}:${args.source_id}`,
})

/**
 * Issue the coupon a spin won.
 *
 * Returns null when the prize is not a coupon — a CREDIT prize is paid through
 * the rewards ledger by the wheel itself, and NOTHING pays nothing. Throws when
 * the prize IS a coupon but cannot be issued: a prize that says "20% off" and
 * silently produces no coupon is the dishonest case, and it has to be loud.
 */
export const couponForSpin = async (
  knex: SqlRunner,
  promotions: PromotionWriter,
  args: {
    customer_id: string
    spin_id: string
    prize: { prize_type: string; promotion_code: string | null; label: string }
    now?: Date
  }
): Promise<IssuedCoupon | null> => {
  if (args.prize.prize_type !== "COUPON") return null
  if (!args.prize.promotion_code) {
    throw new CouponRejected(
      `prize "${args.prize.label}" is a coupon but names no template`
    )
  }

  // The kill switch for issuing. Off means the prize cannot be honoured, which
  // must be an error rather than a silent nothing — the buyer has already been
  // shown what they won.
  const flag = await flagFor(knex, "coupon_issue")
  if (!flag.enabled) {
    throw new CouponRejected("coupon_issue is switched off, so no coupon can be issued")
  }

  const template = await templateFor(knex, args.prize.promotion_code)
  if (!template) {
    throw new CouponRejected(
      `prize "${args.prize.label}" names coupon template ${args.prize.promotion_code}, which does not exist`
    )
  }
  if (!template.enabled) {
    throw new CouponRejected(`coupon template ${template.code} is disabled`)
  }

  return issueCoupon(
    knex,
    promotions,
    specFromTemplate(template, {
      customer_id: args.customer_id,
      source_type: "SPIN",
      source_id: args.spin_id,
    }),
    { now: args.now, expiry_days: template.expiry_days }
  )
}
