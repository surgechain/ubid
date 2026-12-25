/**
 * Reads the facts a buyer order confirmation is built from.
 *
 * Amounts arrive from Medusa as decimal major units and leave as integer minor
 * units through the ledger's single conversion (`ubid-ledger/money.ts`), which
 * refuses rather than rounds. A confirmation that quotes a different number
 * from the ledger is worse than no confirmation.
 */

import { toMinor } from "../ubid-ledger/money"
import type { OrderConfirmationFacts, OrderLine, SellerLines, SqlRunner } from "./types"

export class OrderConfirmationUnsendable extends Error {
  readonly order_id: string
  constructor(order_id: string, reason: string) {
    super(`order ${order_id} cannot be confirmed to a buyer — ${reason}`)
    this.name = "OrderConfirmationUnsendable"
    this.order_id = order_id
  }
}

interface HeaderRow {
  id: string
  display_id: number | string | null
  email: string | null
  currency_code: string | null
  customer_id: string | null
  version: number | string
  totals: Record<string, unknown> | null
  seller_id: string | null
  seller_name: string | null
}

interface LineRow {
  seller_id: string | null
  title: string | null
  variant_title: string | null
  quantity: number | string | null
  unit_price: number | string | null
}

const HEADER_SQL = `
  SELECT o.id, o.display_id, o.email, o.currency_code, o.customer_id, o.version,
         sm.totals AS totals,
         s.id   AS seller_id,
         s.name AS seller_name
    FROM "order" o
    LEFT JOIN order_order_seller_seller l
      ON l.order_id = o.id AND l.deleted_at IS NULL
    LEFT JOIN seller s
      ON s.id = l.seller_id AND s.deleted_at IS NULL
    LEFT JOIN LATERAL (
      SELECT totals FROM order_summary
       WHERE order_id = o.id AND deleted_at IS NULL
       ORDER BY version DESC
       LIMIT 1
    ) sm ON TRUE
   WHERE o.id = :order_id AND o.deleted_at IS NULL
   ORDER BY s.name ASC NULLS LAST`

const LINES_SQL = `
  SELECT l.seller_id,
         oli.title,
         oli.variant_title,
         oi.quantity,
         oli.unit_price
    FROM order_item oi
    JOIN order_line_item oli ON oli.id = oi.item_id AND oli.deleted_at IS NULL
    LEFT JOIN order_order_seller_seller l
      ON l.order_id = oi.order_id AND l.deleted_at IS NULL
   WHERE oi.order_id = :order_id
     AND oi.version  = :version
     AND oi.deleted_at IS NULL
   ORDER BY oli.created_at ASC, oli.id ASC`

/**
 * The buyer-facing total. `original_order_total` is what was agreed at
 * placement; `current_order_total` moves with later edits and would make a
 * confirmation disagree with itself on a replay.
 */
const totalDecimal = (totals: Record<string, unknown> | null): string => {
  const raw = totals?.raw_original_order_total
  if (raw !== null && typeof raw === "object") {
    const { value } = raw as { value?: unknown }
    if (typeof value === "string" || typeof value === "number") {
      return String(value)
    }
  }
  const plain = totals?.original_order_total
  if (typeof plain === "string" || typeof plain === "number") {
    return String(plain)
  }
  return "0"
}

export const loadOrderConfirmationFacts = async (
  sql: SqlRunner,
  order_id: string
): Promise<OrderConfirmationFacts> => {
  const { rows: header } = await sql.raw<HeaderRow>(HEADER_SQL, { order_id })
  if (!header.length) {
    throw new OrderConfirmationUnsendable(order_id, "no such order")
  }

  const first = header[0]
  if (!first.email) {
    throw new OrderConfirmationUnsendable(order_id, "no email address on the order")
  }
  if (!first.currency_code) {
    throw new OrderConfirmationUnsendable(order_id, "no currency on the order")
  }

  const currency = first.currency_code
  const { rows: lineRows } = await sql.raw<LineRow>(LINES_SQL, {
    order_id,
    version: Number(first.version),
  })

  const sellers: SellerLines[] = header.map((row) => ({
    seller_id: row.seller_id ?? "",
    seller_name: row.seller_name ?? "Marketplace",
    lines: [],
    subtotal_minor: 0,
  }))

  const bucketFor = (seller_id: string | null): SellerLines => {
    const match = sellers.find((s) => s.seller_id === (seller_id ?? ""))
    return match ?? sellers[0]
  }

  for (const row of lineRows) {
    const quantity = Number(row.quantity ?? 0)
    const unit = toMinor(row.unit_price ?? 0, currency)
    const line: OrderLine = {
      title: row.title ?? "",
      variant_title: row.variant_title,
      quantity,
      unit_price_minor: unit,
      line_total_minor: unit * quantity,
    }
    const bucket = bucketFor(row.seller_id)
    bucket.lines.push(line)
    bucket.subtotal_minor += line.line_total_minor
  }

  return {
    order_id: first.id,
    display_id: Number(first.display_id ?? 0),
    email: first.email,
    currency_code: currency,
    customer_id: first.customer_id,
    total_minor: toMinor(totalDecimal(first.totals), currency),
    sellers,
  }
}
