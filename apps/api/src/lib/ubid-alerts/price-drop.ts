/**
 * Phase 3 · "the price of the thing you were watching has fallen."
 *
 * Two separate questions, deliberately answered by two different pieces of the
 * system:
 *
 *   DID IT FALL?   Answered here, against the effective price the server
 *                  resolved when the buyer subscribed. That is a fact about
 *                  this buyer's watch, and it needs no history.
 *
 *   WHAT MAY WE    Answered by C-12 — `displayPriceFor` resolves the offer's
 *   CLAIM ABOUT    base price row and puts it through `substantiateDiscount`,
 *   IT?            which calls `referencePriceFor`. ⛔ None of that rule is
 *                  reimplemented here, or softened here. The reference is the
 *                  LOWEST prior OBSERVED price above the current one, a
 *                  BASELINE can never back a "was", and a cut that rounds to
 *                  0% is refused. When the guard refuses, this module emits an
 *                  alert that states the new price and NOTHING else: no "was",
 *                  no percentage, no vaguer wording standing in for one.
 *
 * 🔑 Why an alert still goes out when the guard refuses: the buyer asked to be
 * told when this price fell, and it fell. Withholding the message entirely
 * would be withholding a fact the buyer requested; attaching a percentage uBid
 * cannot back would be the lie. Saying only "it is now ₱X" is the honest
 * remainder, and it is the only thing a refused claim leaves to say.
 */

import { displayPriceFor, effectivePriceFor } from "../ubid-merchandising"
import type { AlertRecipient, PriceDropAlert, SqlRunner } from "./types"

/** `ubid-alert:PRICE_DROP:<subscription>:<currency>:<price now, in centavos>`. */
export const priceDropDedupeKey = (
  subscription_id: string,
  currency_code: string,
  now_minor: number
): string => `ubid-alert:PRICE_DROP:${subscription_id}:${currency_code}:${now_minor}`

export interface PriceDropDecision {
  alert: PriceDropAlert | null
  reason: "no_change" | "price_unresolvable" | "unaddressable" | null
}

/**
 * Decide the price-drop alert for one watch, or decline to.
 *
 * `window_days` is passed straight through to the guard; it is the N of the
 * lowest-price-in-the-window rule, not a tolerance this module applies.
 */
export const priceDropAlertFor = async (
  knex: SqlRunner,
  sub: AlertRecipient,
  now: Date,
  window_days: number
): Promise<PriceDropDecision> => {
  if (!sub.email) {
    return { alert: null, reason: "unaddressable" }
  }
  const anchor = sub.subscribed_price_minor
  if (anchor === null || !Number.isSafeInteger(anchor) || anchor <= 0) {
    // The schema forbids this on a PRICE_DROP row; if it is somehow reached,
    // there is nothing to measure a fall against.
    return { alert: null, reason: "price_unresolvable" }
  }

  let effective: Awaited<ReturnType<typeof effectivePriceFor>> = null
  try {
    effective = await effectivePriceFor(knex, sub.offer_id, sub.currency_code, now)
  } catch {
    // Fail closed. A price that cannot be read is not a price that fell.
    return { alert: null, reason: "price_unresolvable" }
  }
  if (!effective) {
    return { alert: null, reason: "price_unresolvable" }
  }

  // Not lower than what the buyer was watching: nothing happened that they
  // asked to hear about. A RISE is not this alert's business.
  if (effective.amount_minor >= anchor) {
    return { alert: null, reason: "no_change" }
  }

  const alert: PriceDropAlert = {
    alert_type: "PRICE_DROP",
    subscription_id: sub.id,
    customer_id: sub.customer_id,
    offer_id: sub.offer_id,
    variant_id: sub.variant_id,
    title: sub.title,
    to: sub.email,
    currency_code: sub.currency_code,
    now_minor: effective.amount_minor,
    subscribed_price_minor: anchor,
    dedupe_key: priceDropDedupeKey(sub.id, sub.currency_code, effective.amount_minor),
  }

  // ⛔ The claim. Everything below comes back from C-12 or does not exist.
  let display: Awaited<ReturnType<typeof displayPriceFor>> = null
  try {
    display = await displayPriceFor(knex, sub.offer_id, sub.currency_code, {
      at: now,
      effective,
      window_days,
    })
  } catch {
    // An error inside the guard is not a refusal with a reason; it is no
    // answer at all. The alert goes without a claim.
    return { alert: { ...alert, unsubstantiated_reason: "the discount guard could not be reached" }, reason: null }
  }

  if (
    !display ||
    display.was_minor === undefined ||
    display.discount_pct === undefined ||
    // The two halves must describe the same instant: a percentage computed
    // against a price other than the one being announced is a different claim.
    display.now_minor !== effective.amount_minor ||
    // Restated rather than trusted. These are the guard's own refusals, and a
    // claim that reached here having passed neither is one to drop, not fix.
    display.discount_pct <= 0 ||
    display.was_minor <= display.now_minor
  ) {
    return {
      alert: {
        ...alert,
        unsubstantiated_reason:
          display?.unsubstantiated_reason ?? "no substantiated discount for this price",
      },
      reason: null,
    }
  }

  return {
    alert: { ...alert, was_minor: display.was_minor, discount_pct: display.discount_pct },
    reason: null,
  }
}
