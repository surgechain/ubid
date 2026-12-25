/**
 * Phase 3 · "the thing you were waiting for is available again."
 *
 * ⛔ THE RULE THIS FILE EXISTS FOR: unknown stock is NOT in stock.
 * `stockForOffer` returns `null` where no inventory level can be established —
 * no `offer_inventory_item` rows, a failed read, a deleted level — and `null`
 * here fires nothing, writes nothing, and is not allowed to look like a
 * restock. The same reading is also not allowed to CLEAR the knowledge that the
 * offer was out of stock, because a buyer's watch would then be silently
 * cancelled by a query that happened to fail.
 *
 * 🔑 The restock a buyer is told about is a transition, not a level. The
 * subscription remembers the last KNOWN state and the instant it changed;
 * `stock_state_at` is therefore the identity of one restock and is what the
 * dedupe key is built from. A level that merely stays positive is the same
 * restock as yesterday and says nothing further.
 */

import { stockForOffer } from "../ubid-engagement/scarcity"
import { recordKnownStockState } from "./repo"
import type { AlertRecipient, BackInStockAlert, SqlRunner } from "./types"

/** `ubid-alert:BACK_IN_STOCK:<subscription>:<instant the state became IN>`. */
export const backInStockDedupeKey = (
  subscription_id: string,
  restocked_at: Date
): string => `ubid-alert:BACK_IN_STOCK:${subscription_id}:${restocked_at.toISOString()}`

export interface BackInStockDecision {
  alert: BackInStockAlert | null
  reason: "stock_unknown" | "no_change" | "unaddressable" | null
}

/**
 * Decide the back-in-stock alert for one watch, or decline to.
 *
 * The state write happens whether or not an alert follows, because the state is
 * what makes the NEXT decision correct: an offer that sells out again has to be
 * recorded as OUT for its next return to count as a return.
 */
export const backInStockAlertFor = async (
  knex: SqlRunner,
  sub: AlertRecipient
): Promise<BackInStockDecision> => {
  if (!sub.email) {
    return { alert: null, reason: "unaddressable" }
  }

  const available = await stockForOffer(knex, sub.offer_id)

  // ⛔ Unknown. Say nothing, and leave the remembered state exactly as it is.
  if (available === null) {
    return { alert: null, reason: "stock_unknown" }
  }

  if (available <= 0) {
    // Known empty. Recording it is what lets a later return be a return.
    await recordKnownStockState(knex, sub.id, "OUT")
    return { alert: null, reason: "no_change" }
  }

  const state = await recordKnownStockState(knex, sub.id, "IN")
  if (!state) {
    // The subscription was cancelled underneath us, or is not a stock watch.
    return { alert: null, reason: "no_change" }
  }

  return {
    alert: {
      alert_type: "BACK_IN_STOCK",
      subscription_id: sub.id,
      customer_id: sub.customer_id,
      offer_id: sub.offer_id,
      variant_id: sub.variant_id,
      title: sub.title,
      to: sub.email,
      currency_code: sub.currency_code,
      stock_available: available,
      restocked_at: state.state_at,
      dedupe_key: backInStockDedupeKey(sub.id, state.state_at),
    },
    reason: null,
  }
}
