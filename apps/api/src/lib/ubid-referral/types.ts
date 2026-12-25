/** Shared shapes for referral invites. */

export type SqlRunner = {
  raw: (
    sql: string,
    binds?: Record<string, unknown>
  ) => Promise<{ rows: Array<Record<string, unknown>> }>
}

export type ReferralStatus = "LINKED" | "QUALIFIED" | "PAID" | "REFUSED"

export type QualificationState = "PENDING" | "SETTLED" | "IGNORED" | "REFUSED"

export interface InviteCode {
  code: string
  referrer_customer_id: string
  created_at: Date
  revoked_at: Date | null
}

export interface Referral {
  id: string
  referrer_customer_id: string
  referred_customer_id: string
  code: string
  status: ReferralStatus
  linked_at: Date
  qualifying_order_id: string | null
  qualifying_shipment_id: string | null
  qualified_at: Date | null
  /** Null until PAID. There is no column a signup could fill. */
  reward_referrer_minor: number | null
  reward_referred_minor: number | null
  currency_code: string | null
  paid_at: Date | null
  refused_reason: string | null
}

export interface Qualification {
  id: string
  shipment_id: string
  order_id: string
  delivered_at: Date
  state: QualificationState
  reason: string | null
  attempts: number
  settled_at: Date | null
}

/**
 * The reward sizes, read from the flag config.
 *
 * Integer centavos, both sides, never derived from the order value — a
 * percentage of the basket would make the cheapest fraud scale with the size
 * of the fake order.
 */
export interface ReferralRewards {
  referrer_minor: number
  referred_minor: number
  currency_code: string
}

/** What the payment side of an order says, read from uBid's own money core. */
export interface PaymentSignal {
  paid: boolean
  /** Centavos uBid's ledger recorded as actually captured for this order. */
  captured_minor: number
  /** Centavos refunded or charged back. Any amount at all disqualifies. */
  returned_minor: number
  currency_code: string | null
  reason: string
}

/** What the delivery side of an order says, read from the shipping lane. */
export interface DeliverySignal {
  delivered: boolean
  delivered_at: Date | null
  shipment_id: string | null
  shipments: number
  reason: string
}

export interface GrantRef {
  entry_id: string
  amount_minor: number
  /** True when this grant collided with an existing one rather than paying. */
  duplicate: boolean
}

export type Settlement =
  | {
      result: "PAID"
      referral_id: string
      order_id: string
      referrer: GrantRef
      referred: GrantRef
      currency_code: string
      /** True when nothing new was paid — every grant collided. */
      replayed: boolean
    }
  /** Not yet. The row stays PENDING and a later signal settles it. */
  | { result: "PENDING"; reason: string; referral_id: string | null }
  /** This delivery owes nobody. Terminal, and the common answer. */
  | { result: "IGNORED"; reason: string; referral_id: string | null }
  /** Permanently disqualified. Terminal; retrying would pay fraud. */
  | { result: "REFUSED"; reason: string; referral_id: string | null }
