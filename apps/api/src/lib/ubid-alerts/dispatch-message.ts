/**
 * Phase 10 · the two messages Phases 4 and 10 never had a renderer for: a deal
 * that has started, and a cart that was left.
 *
 * The price-drop and back-in-stock bodies already live in `message.ts` and are
 * NOT duplicated here — `dispatch.ts` calls `buildAlertNotification` for those.
 * The shell below repeats `message.ts`'s table markup because that module keeps
 * its `page()` helper private and is outside this lane's file scope to change;
 * when the two are next touched together, the shell belongs in one of them.
 *
 * ⛔ WHAT NEITHER MESSAGE MAY SAY. No price, no total, no "was", no
 * percentage, no coupon code, and no urgency uBid has not measured. C-12's
 * `substantiateDiscount` is the only thing in this build permitted to produce a
 * reference price or a percentage, and it is not consulted on either of these
 * paths — there is no price movement here for it to substantiate. A reminder
 * that said "come back for 10% off" would be claiming a discount nothing
 * produced; a deal-start mail that said "60% off" would be quoting a figure no
 * guard backed. Both say only the fact that was recorded: the deal is open and
 * when it closes, or the cart is still there and how many items are in it.
 */

import { ALERT_CHANNEL } from "./message"
import type { NotificationContent } from "./types"

export const DEAL_START_TEMPLATE = "ubid-deal-start-alert"
export const CART_REMINDER_TEMPLATE = "ubid-abandoned-cart-reminder"

// ⛔ `ALERT_CHANNEL` and `NotificationContent` are imported, not redeclared:
// a second "email" constant in the same lane is a second thing to forget to
// change, and a duplicate export would collide the moment `index.ts` re-exports
// this file.

const escape = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")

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
 * ⛔ ADR-011 §F-43 — there is no preference centre to link to yet, so none is
 * promised. The footer says exactly what the consent artefact actually is: for
 * a deal start, the buyer's own request about that deal.
 */
const DEAL_FOOTER =
  "You are receiving this because you asked uBid to tell you when this deal starts. " +
  "You can stop these alerts in your account at any time."

/**
 * 🔑 A DIFFERENT footer, because a different thing happened. Nobody asked to be
 * reminded about a cart — the cart itself is all uBid has, and the message says
 * that rather than implying a subscription the buyer never made. ADR-011
 * §owed-rulings-1 asks for a lawful-basis ruling on exactly this kind of
 * message and it is NOT answered here; this wording must not be read as the
 * answer.
 */
const CART_FOOTER =
  "You are receiving this because you left items in a cart on uBid. " +
  "You can stop these emails in your account at any time."

/** Hours and days, from two real instants. Never a configured "hurry". */
const closesIn = (ends_at: Date, now: Date): string => {
  const ms = ends_at.getTime() - now.getTime()
  if (ms <= 0) return "shortly"
  const hours = Math.floor(ms / 3_600_000)
  if (hours < 1) return "less than an hour"
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`
  return `${Math.floor(hours / 24)} days`
}

export interface DealStartFacts {
  price_list_id: string
  offer_ids: string[]
  started_at: Date
  ends_at: Date
}

export const renderDealStart = (
  deal: DealStartFacts,
  now: Date
): NotificationContent => {
  const count = deal.offer_ids.length
  // The real number of offers the deal prices, from the calendar entry. "Items
  // are now on deal" when the list is empty, rather than "0 items".
  const items =
    count === 1 ? "an item" : count > 1 ? `${count} items` : "items"

  return {
    subject: "A deal you are watching has started",
    html: page(
      "It has started",
      `The deal you asked to be told about is now open, with ${items} in it. ` +
        `It closes in ${escape(closesIn(deal.ends_at, now))}.`,
      DEAL_FOOTER
    ),
  }
}

export interface CartReminderFacts {
  cart_id: string
  item_count: number
}

export const renderCartReminder = (
  cart: CartReminderFacts
): NotificationContent => {
  const items =
    cart.item_count === 1 ? "an item" : `${cart.item_count} items`

  return {
    // ⛔ No price in the subject, and no "don't miss out". The fact is that the
    // cart is still there.
    subject: "Your uBid cart is still waiting",
    html: page(
      "You left something in your cart",
      `You have ${escape(items)} in your uBid cart. ` +
        `Your cart is still there whenever you want to come back to it.`,
      CART_FOOTER
    ),
  }
}

/**
 * The payload Medusa's notification module is handed for a deal start.
 *
 * 🔑 `idempotency_key` IS the claim's `dedupe_key`, so the module's own
 * idempotency agrees with uBid's rather than being a second opinion.
 */
export const buildDealStartNotification = (
  alert: {
    subscription_id: string
    customer_id: string
    price_list_id: string
    offer_ids: string[]
    to: string
    started_at: Date
    ends_at: Date
    dedupe_key: string
  },
  now: Date
) => ({
  to: alert.to,
  channel: ALERT_CHANNEL,
  template: DEAL_START_TEMPLATE,
  content: renderDealStart(alert, now),
  data: {
    alert_type: "DEAL_STARTED",
    price_list_id: alert.price_list_id,
    offer_ids: alert.offer_ids,
    started_at: alert.started_at.toISOString(),
    ends_at: alert.ends_at.toISOString(),
  },
  idempotency_key: alert.dedupe_key,
  resource_id: alert.subscription_id,
  resource_type: "ubid_deal_start_subscription",
  receiver_id: alert.customer_id,
})

/** The payload for an abandoned-cart reminder. */
export const buildCartReminderNotification = (alert: {
  cart_id: string
  customer_id: string
  to: string
  item_count: number
  last_activity_at: Date
  dedupe_key: string
}) => ({
  to: alert.to,
  channel: ALERT_CHANNEL,
  template: CART_REMINDER_TEMPLATE,
  content: renderCartReminder(alert),
  data: {
    alert_type: "ABANDONED_CART",
    cart_id: alert.cart_id,
    item_count: alert.item_count,
    last_activity_at: alert.last_activity_at.toISOString(),
    // ⛔ Present and false on purpose. A renderer downstream that looks for a
    // discount finds an explicit "there is none" rather than an absent key it
    // could mistake for "not computed yet".
    discount_claimed: false,
  },
  idempotency_key: alert.dedupe_key,
  resource_id: alert.cart_id,
  resource_type: "cart",
  receiver_id: alert.customer_id,
})

export type DealStartNotification = ReturnType<typeof buildDealStartNotification>
export type CartReminderNotification = ReturnType<typeof buildCartReminderNotification>
