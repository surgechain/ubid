/**
 * uBid marketplace ledger types (ADR-008).
 *
 * Amounts are ALWAYS signed integers in minor units. A `number` in this file is
 * a whole count of centavos, never pesos and never a float.
 */

export type LedgerKind =
  | "ORDER_PAYMENT"
  | "SELLER_GROSS"
  | "UBID_COMMISSION"
  | "SHIPPING"
  | "REFUND"
  | "CHARGEBACK"
  | "ADJUSTMENT"
  | "PAYOUT_PENDING"
  | "PAYOUT"
  | "PAYOUT_FAILED"
  | "PAYOUT_REVERSAL"

export type LedgerState = "PENDING" | "AVAILABLE" | "SETTLED" | "REVERSED"

export type LedgerEntryInput = {
  kind: LedgerKind
  /** Omitted only for ORDER_PAYMENT, which belongs to uBid rather than a seller. */
  seller_id?: string | null
  order_id?: string | null
  order_group_id?: string | null
  payment_id?: string | null
  capture_id?: string | null
  refund_id?: string | null
  payout_id?: string | null
  currency_code: string
  amount_minor: number
  /**
   * Must be derived from the source event, never from a clock or a random
   * value: a random key makes a replay look like a new fact.
   */
  idempotency_key: string
  state?: LedgerState
  /** When a PENDING entry becomes withdrawable. Required for PENDING. */
  available_at?: string | null
  reverses_entry_id?: string | null
  reason?: string | null
  metadata?: Record<string, unknown>
}

export type LedgerEntry = LedgerEntryInput & {
  id: string
  state: LedgerState
  created_at: string
}

export type SellerBalance = {
  seller_id: string
  currency_code: string
  available_minor: number
  pending_minor: number
  balance_minor: number
  lifetime_minor: number
}

/** One seller's economics on one order, derived from the order itself. */
export type SellerAllocation = {
  seller_id: string
  order_id: string
  currency_code: string
  /** Merchandise the seller sold, in minor units. */
  gross_minor: number
  /** Shipping attributed to this seller's own shipping methods. */
  shipping_minor: number
  /** uBid's fee. Reported POSITIVE here; written to the ledger as a debit. */
  commission_minor: number
}

export type OrderGroupAllocation = {
  order_group_id: string | null
  payment_id: string
  currency_code: string
  /** What the buyer actually paid, in minor units. */
  payment_minor: number
  sellers: SellerAllocation[]
}
