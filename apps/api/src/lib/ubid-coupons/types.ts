/**
 * Shapes for the coupon wallet.
 *
 * A uBid coupon IS a Medusa promotion. Nothing in this folder computes a
 * discount, decides whether a promotion applies to a line, or adjusts a cart —
 * the promotion module does all of that, and a second implementation of it
 * would be a second set of rules to keep honest. What lives here is the link
 * from a reward to a promotion, the terms mirrored for display, and the reads a
 * wallet page needs.
 */

export type SqlRunner = {
  raw: (
    sql: string,
    binds?: Record<string, unknown>
  ) => Promise<{ rows: Array<Record<string, unknown>> }>
}

export type DiscountKind = "PERCENT" | "FIXED"

export type CouponSource = "SPIN" | "CHECKIN" | "MISSION" | "REFERRAL" | "ADJUSTMENT"

/**
 * What a reward asks to be issued.
 *
 * Integers throughout. A percentage is basis points (1000 = 10.00%) and an
 * amount is minor units, because both end up compared against real money and a
 * float in either place is a discount nobody can reconcile afterwards.
 */
export interface CouponSpec {
  customer_id: string
  discount_type: DiscountKind
  /** PERCENT only. 1..10000, where 10000 is 100%. */
  percent_bps?: number | null
  /** FIXED only. Minor units, > 0. */
  fixed_minor?: number | null
  /** Required for FIXED; optional on PERCENT, where it scopes the minimum spend. */
  currency_code?: string | null
  /** A condition on SPENDING the coupon. 0 means none. */
  min_spend_minor: number
  source_type: CouponSource
  source_id?: string | null
  /**
   * 🔑 The whole idempotency mechanism. The same key never issues twice: the
   * grant table has a UNIQUE constraint on it and the promotion code is derived
   * from it, so Medusa's unique code index refuses a duplicate too.
   */
  idempotency_key: string
}

export interface IssuedCoupon {
  grant_id: string
  promotion_id: string
  code: string
  campaign_id: string
  /** The campaign's real `ends_at`. Read back, never the duration we asked for. */
  expires_at: Date
  /** True when this key had already issued; the coupon is the original one. */
  duplicate: boolean
}

export type CouponStatus = "ACTIVE" | "EXPIRING" | "USED" | "EXPIRED" | "REVOKED"

export interface WalletCoupon {
  grant_id: string
  code: string
  discount_type: DiscountKind
  percent_bps: number | null
  fixed_minor: number | null
  currency_code: string | null
  /** As it stands on the promotion rule, not as it was asked for. */
  min_spend_minor: number
  status: CouponStatus
  /** The campaign's `ends_at`. Null only for a promotion with no campaign. */
  expires_at: string | null
  /**
   * 🔑 The countdown, computed from the real expiry at read time. Negative is
   * clamped to 0 and the status is EXPIRED; there is no stored duration here
   * that could keep counting after the coupon died.
   */
  seconds_remaining: number | null
  source_type: CouponSource
  granted_at: string
  redeemed_at: string | null
}

export interface Wallet {
  customer_id: string
  /** uBid's clock, so a countdown is not run against the device's. */
  server_now: string
  active: WalletCoupon[]
  /** A subset of `active`: those inside the configured expiring window. */
  expiring: WalletCoupon[]
  used: WalletCoupon[]
  expired: WalletCoupon[]
}

export interface Applicability {
  applicable: boolean
  /** Null when applicable. One sentence, safe to show a buyer. */
  reason: string | null
  coupon: WalletCoupon | null
}
