/** Shared shapes for the engagement engine. */

export type SqlRunner = {
  raw: (sql: string, binds?: Record<string, unknown>) => Promise<{ rows: Array<Record<string, unknown>> }>
}

export type EngagementEventType =
  | "PRODUCT_VIEW"
  | "ADD_TO_CART"
  | "CHECKIN"
  | "SPIN"
  | "MISSION_PROGRESS"
  | "WISHLIST_ADD"

export type LedgerEntryType =
  | "SPIN_REWARD"
  | "CHECKIN_REWARD"
  | "MISSION_REWARD"
  | "REFERRAL_REWARD"
  | "SPEND"
  | "EXPIRY"
  | "ADJUSTMENT"

export interface GrantInput {
  customer_id: string
  amount_minor: number
  currency_code: string
  entry_type: LedgerEntryType
  /** The whole idempotency mechanism. A replay collides on this. */
  idempotency_key: string
  reason?: string | null
  ref_type?: string | null
  ref_id?: string | null
}

export interface Balance {
  customer_id: string
  currency_code: string
  balance_minor: number
  entry_count: number
}

/**
 * Real scarcity, read from real tables.
 *
 * Every field here is derived at read time. None of it is stored, because a
 * stored count can drift from the truth and a drifted count is
 * indistinguishable from a fabricated one.
 */
export interface ScarcitySignal {
  variant_id: string
  /** Real inventory. `null` means unknown — show nothing, never a number. */
  stock: number | null
  /** `null` means the read failed. A failed read is not "nobody bought it". */
  sold_24h: number | null
  carts_now: number | null
}

export interface DealWindow {
  price_list_id: string
  offer_id: string | null
  /** The deal's own ends_at. A countdown renders this and nothing else. */
  ends_at: Date
  starts_at: Date | null
  ended: boolean
}
