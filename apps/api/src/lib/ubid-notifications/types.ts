/** Minimal `knex.raw` seam, so the SQL in this lane is testable against a real database. */
export interface SqlRunner {
  raw<TRow = Record<string, unknown>>(
    sql: string,
    bindings?: Record<string, unknown>
  ): Promise<{ rows: TRow[] }>
}

export interface OrderLine {
  title: string
  variant_title: string | null
  quantity: number
  unit_price_minor: number
  line_total_minor: number
}

export interface SellerLines {
  seller_id: string
  seller_name: string
  lines: OrderLine[]
  subtotal_minor: number
}

/** Everything the buyer confirmation needs, read once per order. */
export interface OrderConfirmationFacts {
  order_id: string
  display_id: number
  email: string
  currency_code: string
  customer_id: string | null
  total_minor: number
  sellers: SellerLines[]
}

export interface NotificationContent {
  subject: string
  html: string
}

export interface OrderConfirmationNotification {
  to: string
  channel: string
  template: string
  content: NotificationContent
  data: Record<string, unknown>
  idempotency_key: string
  resource_id: string
  resource_type: string
  receiver_id?: string
}
