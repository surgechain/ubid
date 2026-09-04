/** Provider event inbox types (ADR-009 §4.2). */

export type PaymentEventStatus = "PENDING" | "POSTED" | "REFUSED" | "IGNORED"

/** What a provider event means to uBid, once translated out of provider shape. */
export type NormalisedEventKind =
  | "CAPTURE_SUCCEEDED"
  | "REFUND_SUCCEEDED"
  | "CHARGEBACK"
  | "PAYOUT_SUCCEEDED"
  | "PAYOUT_FAILED"
  | "IGNORED"

export type PaymentEventRow = {
  id: string
  provider: string
  provider_event_id: string
  event_type: string
  payload: Record<string, unknown>
  signature_verified: boolean
  status: PaymentEventStatus
  attempts: number
  last_error: string | null
  received_at: string
  posted_at: string | null
}

export type NormalisedEvent = {
  kind: NormalisedEventKind
  /** The provider's id for the money movement itself, not for the notification. */
  reference_id: string
  payment_id?: string | null
  order_group_id?: string | null
  order_id?: string | null
  seller_id?: string | null
  payout_id?: string | null
  currency_code?: string
  /** Decimal major units as the provider states them. Converted at the boundary. */
  amount?: string | number
}
