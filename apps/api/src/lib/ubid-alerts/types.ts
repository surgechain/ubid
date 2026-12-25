/** Shared shapes for Phase 3 alerts. Amounts are integer centavos throughout. */

/** The same `knex.raw` seam the rest of the uBid lanes test against. */
export type SqlRunner = {
  raw: (
    sql: string,
    binds?: Record<string, unknown>
  ) => Promise<{ rows: Array<Record<string, unknown>> }>
}

export type AlertType = "PRICE_DROP" | "BACK_IN_STOCK"

/**
 * The last KNOWN stock state of a watched offer.
 *
 * There is no `UNKNOWN` member, deliberately: unknown is the absence of a
 * reading, not a reading. A failed inventory read leaves the stored state
 * alone.
 */
export type StockState = "IN" | "OUT"

export interface AlertSubscription {
  id: string
  customer_id: string
  alert_type: AlertType
  offer_id: string
  variant_id: string | null
  currency_code: string
  /** PRICE_DROP: the effective price when the buyer asked. */
  subscribed_price_minor: number | null
  /** BACK_IN_STOCK: last known state, and when it last changed. */
  stock_state: StockState | null
  stock_state_at: Date | null
  created_at: Date
  cancelled_at: Date | null
}

/** A subscription plus the address and title an alert would need. */
export interface AlertRecipient extends AlertSubscription {
  /** From `customer.email`. Null means the alert is unaddressable. */
  email: string | null
  /** From `product.title`, through the offer. Null rather than invented. */
  title: string | null
}

interface AlertBase {
  subscription_id: string
  customer_id: string
  offer_id: string
  variant_id: string | null
  /** What the dedupe is keyed on. One movement, one key, one message. */
  dedupe_key: string
  to: string
  /** The offer's product title, for the message. Never invented. */
  title: string | null
}

/**
 * A price fell for a buyer who asked to be told.
 *
 * 🔑 `was_minor` and `discount_pct` are present ONLY when C-12's
 * `substantiateDiscount` returned them. When it refused, the alert still goes —
 * the price really did fall, and the buyer asked — but it carries no reference
 * price and no percentage, and `unsubstantiated_reason` records why for the log
 * rather than for the buyer.
 */
export interface PriceDropAlert extends AlertBase {
  alert_type: "PRICE_DROP"
  currency_code: string
  now_minor: number
  /** The price the buyer subscribed at. Context, never a "was" claim. */
  subscribed_price_minor: number
  was_minor?: number
  discount_pct?: number
  unsubstantiated_reason?: string
}

/** Real, sellable, known-positive inventory returned. */
export interface BackInStockAlert extends AlertBase {
  alert_type: "BACK_IN_STOCK"
  currency_code: string
  stock_available: number
  /** The instant the state changed to IN — the identity of this restock. */
  restocked_at: Date
}

export type DecidedAlert = PriceDropAlert | BackInStockAlert

/** Why a live subscription produced nothing on this pass. */
export type AlertSkipReason =
  | "flag_off"
  | "opted_out"
  | "no_change"
  | "offer_unavailable"
  | "price_unresolvable"
  | "stock_unknown"
  | "already_notified"
  | "unaddressable"

export interface SkippedAlert {
  subscription_id: string
  alert_type: AlertType
  reason: AlertSkipReason
}

/** The rendered message. Same shape the order confirmation hands the module. */
export interface NotificationContent {
  subject: string
  html: string
}
