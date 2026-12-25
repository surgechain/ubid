/**
 * A referral was refused.
 *
 * Refusals are named rather than generic because every one of them is a
 * fraud boundary the caller is allowed to see: a storefront that is told only
 * "invalid code" will have the buyer retyping a code that is correct.
 */
export class ReferralRejected extends Error {
  readonly code: ReferralRefusal

  constructor(code: ReferralRefusal, reason: string) {
    super(`referral rejected — ${reason}`)
    this.name = "ReferralRejected"
    this.code = code
  }
}

export type ReferralRefusal =
  | "FEATURE_OFF"
  | "NO_ACCOUNT"
  | "UNKNOWN_CODE"
  | "REVOKED_CODE"
  | "SELF_REFERRAL"
  | "MUTUAL_REFERRAL"
  | "ALREADY_REFERRED"
  | "EXISTING_CUSTOMER"
  | "REWARD_CONFIG"
