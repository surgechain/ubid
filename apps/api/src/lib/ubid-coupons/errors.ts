export class CouponRejected extends Error {
  constructor(reason: string) {
    super(`coupon rejected — ${reason}`)
    this.name = "CouponRejected"
  }
}

/**
 * Raised when a coupon cannot be applied or redeemed.
 *
 * Separate from `CouponRejected`, which is about issuing one. The distinction
 * matters at the boundary: a rejected issue is a server fault to log, while a
 * refused application is a sentence to show the buyer.
 */
export class CouponNotApplicable extends Error {
  readonly code: string
  constructor(code: string, reason: string) {
    super(reason)
    this.name = "CouponNotApplicable"
    this.code = code
  }
}
