export type ProposalStatus =
  | "OPEN" | "ACCEPTED" | "DECLINED" | "COUNTERED"
  | "WITHDRAWN" | "EXPIRED" | "PURCHASED" | "SOLD_OUT"

export interface PriceProposal {
  id: string
  thread_id: string
  version: number
  parent_id: string | null
  offer_id: string
  seller_id: string
  customer_id: string
  variant_id: string
  proposed_by: "buyer" | "seller"
  amount: string | number
  currency_code: string
  quantity: number
  status: ProposalStatus
  expires_at: string
  entitlement_price_list_id: string | null
  entitlement_expires_at: string | null
  order_id: string | null
  decline_reason: string | null
}

export interface ProposalPolicy {
  seller_id: string
  offer_id: string | null
  enabled: boolean
  min_amount: number | null
  min_percent_of_price: number | null
  auto_reject_below: boolean
  proposal_ttl_hours: number
  entitlement_ttl_hours: number
  max_open_per_buyer: number
  cooldown_minutes: number
  blocked_customer_ids: string[]
}

/**
 * What a buyer is allowed to see. The seller's floor and thresholds are
 * deliberately absent: exposing them would let a buyer bid the minimum every
 * time, which is the whole negotiation given away.
 */
export const buyerView = (p: PriceProposal) => ({
  id: p.id,
  thread_id: p.thread_id,
  version: p.version,
  offer_id: p.offer_id,
  amount: Number(p.amount),
  currency_code: p.currency_code,
  quantity: p.quantity,
  status: p.status,
  proposed_by: p.proposed_by,
  expires_at: p.expires_at,
  purchasable_until: p.entitlement_expires_at,
  order_id: p.order_id,
})
