export type AuthorityMode = "none" | "counter_only" | "accept_and_counter"

export interface Mandate {
  id: string
  seller_id: string
  offer_id: string | null
  version: number
  policy_kind: "GROSS_PRICE" | "NET_MARGIN"
  authority_mode: AuthorityMode
  floor_amount: number | null
  floor_percent: number | null
  accept_at_or_above: number | null
  accept_percent: number | null
  max_rounds: number
  counter_ttl_minutes: number
  entitlement_ttl_hours: number
  min_stock_to_bargain: number
  max_live_entitlements: number
  bargain_during_promotion: boolean
  counter_low_offers: boolean
  max_open_per_buyer: number
  cooldown_minutes: number
  max_per_buyer_per_day: number
  status: "active" | "paused" | "superseded"
}

export type DecisionKind =
  | "ALREADY_BETTER" | "ACCEPT" | "COUNTER" | "DECLINE" | "ESCALATE" | "BLOCKED"

export interface Decision {
  decision: DecisionKind
  /** the counter, or the price being accepted */
  amount?: number
  /** the exact rule that authorised this outcome — recorded, and shown to sellers */
  rule: string
}

export interface DecisionContext {
  /** effective price: the lowest price this buyer can already obtain. A CEILING. */
  E: number
  /** the buyer's amount */
  B: number
  quantity: number
  /** 0 for the opening offer */
  round: number
  mandate: Mandate | null
  stock: number
  liveEntitlements: number
  promotionActive: boolean
}

/**
 * The four consumer outcomes. Deal Check words these; the engine never does.
 * uBid speaks as itself and never as the seller — no human seller was involved.
 */
export const CONSUMER_COPY = {
  DEAL: (amount: string) => `Deal. You got it for ${amount}.`,
  COUNTER: (amount: string) => `We checked the seller's terms. We can do ${amount}.`,
  ALREADY_BETTER: (amount: string) => `Good news — it's already available for ${amount}.`,
  NO_DEAL: (listed: string) =>
    `We couldn't get that price. You can still buy it for ${listed}.`,
}
