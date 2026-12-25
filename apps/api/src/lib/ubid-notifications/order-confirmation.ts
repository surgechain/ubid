/**
 * The buyer order-confirmation message.
 *
 * Rendered in the repository rather than referencing a hosted template id.
 * SendGrid cannot mix the two (`notification-sendgrid/dist/services/sendgrid.js`
 * L33-45) and a hosted body lives outside git, outside review and outside the
 * restore in `PRESERVATION.md`. `send-invitation-email.ts` L58-70 is the house
 * precedent for passing `content`.
 */

import { fromMinor } from "../ubid-ledger/money"
import type {
  NotificationContent,
  OrderConfirmationFacts,
  OrderConfirmationNotification,
} from "./types"

export const ORDER_CONFIRMATION_TEMPLATE = "ubid-order-confirmation"
export const ORDER_CONFIRMATION_CHANNEL = "email"

/**
 * Derived from the order id alone, so a redelivered `order.placed` — the Redis
 * bus does redeliver — resolves to the notification already sent rather than a
 * second confirmation. No clock, no counter.
 */
export const orderConfirmationIdempotencyKey = (order_id: string): string =>
  `ubid-order-confirmation:${order_id}`

const escape = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")

const money = (minor: number, currency: string): string =>
  `${currency.toUpperCase()} ${fromMinor(minor, currency)}`

const renderContent = (facts: OrderConfirmationFacts): NotificationContent => {
  const currency = facts.currency_code
  const sellerBlocks = facts.sellers
    .map((seller) => {
      const lines = seller.lines
        .map(
          (line) => `
            <tr>
              <td style="padding:6px 0;font-size:14px;color:#18181b;">
                ${escape(line.title)}${line.variant_title ? ` &middot; ${escape(line.variant_title)}` : ""}
                <span style="color:#71717a;">&times;${line.quantity}</span>
              </td>
              <td style="padding:6px 0;font-size:14px;color:#18181b;text-align:right;white-space:nowrap;">
                ${money(line.line_total_minor, currency)}
              </td>
            </tr>`
        )
        .join("")

      return `
        <tr>
          <td colspan="2" style="padding:20px 0 4px;font-size:13px;font-weight:600;color:#52525b;text-transform:uppercase;letter-spacing:0.04em;">
            Sold by ${escape(seller.seller_name)}
          </td>
        </tr>
        ${lines}
        <tr>
          <td style="padding:6px 0;font-size:13px;color:#71717a;">Subtotal</td>
          <td style="padding:6px 0;font-size:13px;color:#71717a;text-align:right;">
            ${money(seller.subtotal_minor, currency)}
          </td>
        </tr>`
    })
    .join("")

  const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background-color:#f4f4f5;">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:40px 20px;">
    <tr>
      <td align="center">
        <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;padding:40px;">
          <tr>
            <td colspan="2" style="font-size:20px;font-weight:600;color:#18181b;padding-bottom:8px;">
              Order #${facts.display_id} is confirmed
            </td>
          </tr>
          <tr>
            <td colspan="2" style="font-size:14px;color:#52525b;line-height:1.6;padding-bottom:8px;">
              Thanks for your order. Here is what the seller is preparing.
            </td>
          </tr>
          ${sellerBlocks}
          <tr>
            <td style="padding:16px 0 0;border-top:1px solid #e4e4e7;font-size:15px;font-weight:600;color:#18181b;">Total</td>
            <td style="padding:16px 0 0;border-top:1px solid #e4e4e7;font-size:15px;font-weight:600;color:#18181b;text-align:right;">
              ${money(facts.total_minor, currency)}
            </td>
          </tr>
          <tr>
            <td colspan="2" style="font-size:12px;color:#a1a1aa;padding-top:32px;">
              You are receiving this because you placed this order.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

  return { subject: `Order #${facts.display_id} is confirmed`, html }
}

export const buildOrderConfirmation = (
  facts: OrderConfirmationFacts
): OrderConfirmationNotification => ({
  to: facts.email,
  channel: ORDER_CONFIRMATION_CHANNEL,
  template: ORDER_CONFIRMATION_TEMPLATE,
  content: renderContent(facts),
  data: {
    order_id: facts.order_id,
    display_id: facts.display_id,
    currency_code: facts.currency_code,
    total_minor: facts.total_minor,
    sellers: facts.sellers.map((seller) => ({
      seller_id: seller.seller_id,
      seller_name: seller.seller_name,
      subtotal_minor: seller.subtotal_minor,
      lines: seller.lines.map((line) => ({
        title: line.title,
        variant_title: line.variant_title,
        quantity: line.quantity,
        unit_price_minor: line.unit_price_minor,
        line_total_minor: line.line_total_minor,
      })),
    })),
  },
  idempotency_key: orderConfirmationIdempotencyKey(facts.order_id),
  resource_id: facts.order_id,
  resource_type: "order",
  ...(facts.customer_id ? { receiver_id: facts.customer_id } : {}),
})
