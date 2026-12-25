/**
 * An ordinary refusal — a closed window, a switched-off feature, a team that is
 * already full — is not an exception. Those come back as a `JoinResult` with a
 * `refusal`, because they are answers a storefront renders rather than faults.
 *
 * These two are for the caller's own mistakes and for the money path.
 */
export class GroupBuyRejected extends Error {
  constructor(reason: string) {
    super(`group buy rejected — ${reason}`)
    this.name = "GroupBuyRejected"
  }
}

/**
 * 💰 Raised when a refund is asked for that no payment provider could perform.
 *
 * This is deliberately loud rather than a silent no-op. With payments parked,
 * every obligation has `collected_minor = 0`: there is a real entitlement on
 * record and no cash behind it. Quietly marking such an obligation
 * "DISCHARGED" would put a refund in the book that never happened, which is the
 * one thing a money path must never do.
 */
export class RefundNotPayable extends Error {
  readonly obligation_id: string
  constructor(obligation_id: string, reason: string) {
    super(`refund obligation ${obligation_id} cannot be paid — ${reason}`)
    this.name = "RefundNotPayable"
    this.obligation_id = obligation_id
  }
}
