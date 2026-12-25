/**
 * The alert messages.
 *
 * Rendered here rather than referenced as a hosted template id, for the reason
 * `ubid-notifications/order-confirmation.ts` gives: SendGrid cannot mix a
 * hosted template with `content`, and a body that lives outside git lives
 * outside review and outside the `PRESERVATION.md` restore.
 *
 * 🔑 The copy is written so that the substantiated and unsubstantiated cases
 * are DIFFERENT SENTENCES, not the same sentence with a number missing. When
 * C-12's guard refuses, the message says the price is now ₱X and stops. There
 * is no "was", no strikethrough, no "down from", and no softened stand-in like
 * "big savings" — a claim uBid cannot back is not improved by making it vaguer.
 */

import { fromMinor } from "../ubid-ledger/money"
import type { DecidedAlert, NotificationContent } from "./types"

export const PRICE_DROP_TEMPLATE = "ubid-price-drop-alert"
export const BACK_IN_STOCK_TEMPLATE = "ubid-back-in-stock-alert"
export const ALERT_CHANNEL = "email"

const escape = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")

const money = (minor: number, currency: string): string =>
  `${currency.toUpperCase()} ${fromMinor(minor, currency)}`

/** "the item you are watching" when the catalogue gives us no title to use. */
const subjectOf = (alert: DecidedAlert): string =>
  alert.title ? escape(alert.title) : "the item you are watching"

const page = (heading: string, body: string, footer: string): string => `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background-color:#f4f4f5;">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:40px 20px;">
    <tr>
      <td align="center">
        <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;padding:40px;">
          <tr><td style="font-size:20px;font-weight:600;color:#18181b;padding-bottom:12px;">${heading}</td></tr>
          <tr><td style="font-size:14px;color:#52525b;line-height:1.6;">${body}</td></tr>
          <tr><td style="font-size:12px;color:#a1a1aa;padding-top:32px;">${footer}</td></tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

/**
 * Why the footer says what it says: the only consent artefact behind this
 * message is the buyer's own request to be told about this item, so the message
 * says exactly that and nothing broader. ⛔ ADR-011 §F-43 — there is no
 * preference centre to link to yet, so none is promised.
 */
const FOOTER =
  "You are receiving this because you asked uBid to tell you about this item. " +
  "You can stop these alerts in your account at any time."

export const renderAlert = (alert: DecidedAlert): NotificationContent => {
  const subject_name = subjectOf(alert)

  if (alert.alert_type === "BACK_IN_STOCK") {
    return {
      subject: `Back in stock: ${alert.title ?? "an item you are watching"}`,
      html: page(
        "It is available again",
        `<strong>${subject_name}</strong> is back in stock — ` +
          `${alert.stock_available} available right now.`,
        FOOTER
      ),
    }
  }

  const now = money(alert.now_minor, alert.currency_code)

  // ⛔ The only branch that may show a reference price or a percentage, and it
  // is reached only when `substantiateDiscount` returned both.
  if (alert.was_minor !== undefined && alert.discount_pct !== undefined) {
    return {
      subject: `Price drop: ${alert.title ?? "an item you are watching"} is ${alert.discount_pct}% off`,
      html: page(
        `Now ${now}`,
        `<strong>${subject_name}</strong> is now <strong>${now}</strong>, ` +
          `down ${alert.discount_pct}% from ${money(alert.was_minor, alert.currency_code)}.`,
        FOOTER
      ),
    }
  }

  // No reference price uBid can back. The fact — the price moved, and what it
  // is now — is all that is said.
  return {
    subject: `Price change: ${alert.title ?? "an item you are watching"} is now ${now}`,
    html: page(
      `Now ${now}`,
      `The price of <strong>${subject_name}</strong> has changed. It is now <strong>${now}</strong>.`,
      FOOTER
    ),
  }
}

/** The payload Medusa's notification module is handed. */
export const buildAlertNotification = (alert: DecidedAlert) => ({
  to: alert.to,
  channel: ALERT_CHANNEL,
  template:
    alert.alert_type === "PRICE_DROP" ? PRICE_DROP_TEMPLATE : BACK_IN_STOCK_TEMPLATE,
  content: renderAlert(alert),
  data:
    alert.alert_type === "PRICE_DROP"
      ? {
          alert_type: alert.alert_type,
          offer_id: alert.offer_id,
          variant_id: alert.variant_id,
          currency_code: alert.currency_code,
          now_minor: alert.now_minor,
          subscribed_price_minor: alert.subscribed_price_minor,
          // Absent, not null-as-zero, when the guard refused.
          ...(alert.was_minor !== undefined ? { was_minor: alert.was_minor } : {}),
          ...(alert.discount_pct !== undefined ? { discount_pct: alert.discount_pct } : {}),
        }
      : {
          alert_type: alert.alert_type,
          offer_id: alert.offer_id,
          variant_id: alert.variant_id,
          stock_available: alert.stock_available,
          restocked_at: alert.restocked_at.toISOString(),
        },
  // 🔑 The same key the claim row is written under, so the module's own
  // idempotency agrees with uBid's rather than being a second opinion.
  idempotency_key: alert.dedupe_key,
  resource_id: alert.subscription_id,
  resource_type: "ubid_alert_subscription",
  receiver_id: alert.customer_id,
})

export type AlertNotification = ReturnType<typeof buildAlertNotification>
