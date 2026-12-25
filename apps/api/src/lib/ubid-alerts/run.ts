/**
 * Phase 3 · deciding which alerts are owed, and claiming the right to send them.
 *
 * The order of the gates is the design, and it is deliberately
 * cheapest-and-most-refusing first:
 *
 *   1. FLAG. Off means no queries at all — an alert class nobody switched on
 *      must be indistinguishable from a quiet one, not merely unsent.
 *   2. VISIBILITY. An offer whose seller is closed, suspended or deleted is
 *      not something a buyer can act on, so there is nothing worth saying
 *      about its price or its stock. The predicate is `visibleOfferIdsByIds`'s,
 *      not a restatement of it.
 *   3. OPT-OUT. Checked before any claim is written and before the notification
 *      module is reached, which is where ADR-011 §3 says a consent gate has to
 *      sit. Fails CLOSED: an unreadable preference is a withdrawal.
 *   4. THE FACT. Did the price actually fall / did real stock actually return.
 *   5. THE CLAIM. For a price drop only, and only from C-12's guard.
 *   6. THE DEDUPE. A unique insert. Losing it means staying quiet.
 *
 * ⛔ Nothing in this module sends anything. `claimDueAlerts` decides and
 * records; delivery is `send.ts`, which is the only place the notification
 * module is touched. That split is what lets every rule above be tested against
 * a real database without a provider, a credential or a message.
 */

import { configInt, flagFor } from "../ubid-engagement/flags"
import { REFERENCE_WINDOW_DAYS } from "../ubid-price-history"
import { MAX_OFFERS, visibleOfferIdsByIds } from "../ubid-merchandising/visible-offers"
import { backInStockAlertFor } from "./back-in-stock"
import { priceDropAlertFor } from "./price-drop"
import { claimAlert, dueSubscriptions, isOptedOut } from "./repo"
import type { AlertRecipient, AlertType, DecidedAlert, SkippedAlert, SqlRunner } from "./types"

export const PRICE_DROP_FLAG = "price_drop_alerts"
export const BACK_IN_STOCK_FLAG = "back_in_stock_alerts"

/** How many watches one pass will look at, per alert type, absent a flag config. */
export const DEFAULT_MAX_PER_RUN = 500

export interface AlertRunResult {
  /** Claimed, unsent, and owed to a buyer. Hand these to `deliverAlerts`. */
  claimed: DecidedAlert[]
  /** Every live watch that produced nothing, and why. */
  skipped: SkippedAlert[]
  /** uBid's clock, so a caller reasons from the same instant the run did. */
  server_now: Date
}

/**
 * The visible subset of a batch of offer ids.
 *
 * Chunked at `MAX_OFFERS` because that is the contract of the reader being
 * reused — it caps its own result, so handing it more than a page would
 * silently drop watches rather than refuse them.
 */
const visibleOffers = async (
  knex: SqlRunner,
  offer_ids: string[]
): Promise<Set<string>> => {
  const visible = new Set<string>()
  const unique = [...new Set(offer_ids)]
  for (let i = 0; i < unique.length; i += MAX_OFFERS) {
    try {
      const page = await visibleOfferIdsByIds(knex, unique.slice(i, i + MAX_OFFERS))
      page.forEach((id) => visible.add(id))
    } catch {
      // Fail closed: a visibility read that breaks makes the whole chunk
      // invisible, so nothing is announced about an offer whose seller state
      // could not be established.
    }
  }
  return visible
}

const evaluate = async (
  knex: SqlRunner,
  alert_type: AlertType,
  sub: AlertRecipient,
  now: Date,
  window_days: number
): Promise<{ alert: DecidedAlert | null; reason: SkippedAlert["reason"] | null }> => {
  if (alert_type === "PRICE_DROP") {
    const decision = await priceDropAlertFor(knex, sub, now, window_days)
    return { alert: decision.alert, reason: decision.reason }
  }
  const decision = await backInStockAlertFor(knex, sub)
  return { alert: decision.alert, reason: decision.reason }
}

/**
 * One pass over the live watches of one alert type.
 *
 * Exported separately so a caller — or a test — can exercise one alert type
 * without the other's flag mattering.
 */
export const claimDueAlertsOfType = async (
  knex: SqlRunner,
  alert_type: AlertType,
  now: Date = new Date()
): Promise<AlertRunResult> => {
  const result: AlertRunResult = { claimed: [], skipped: [], server_now: now }

  const flag = await flagFor(
    knex,
    alert_type === "PRICE_DROP" ? PRICE_DROP_FLAG : BACK_IN_STOCK_FLAG
  )
  if (!flag.enabled) {
    // No queries, no rows read, nothing recorded as skipped — there is no
    // surface to be quiet about.
    return result
  }

  const limit = configInt(flag, "max_per_run", DEFAULT_MAX_PER_RUN)
  const window_days = configInt(flag, "window_days", REFERENCE_WINDOW_DAYS)
  const subs = await dueSubscriptions(knex, alert_type, limit)
  if (!subs.length) return result

  const visible = await visibleOffers(knex, subs.map((s) => s.offer_id))

  // One read per customer per pass, not one per watch: a buyer watching forty
  // offers is one person with one preference.
  const optedOut = new Map<string, boolean>()

  for (const sub of subs) {
    if (!visible.has(sub.offer_id)) {
      result.skipped.push({ subscription_id: sub.id, alert_type, reason: "offer_unavailable" })
      continue
    }

    if (!optedOut.has(sub.customer_id)) {
      optedOut.set(sub.customer_id, await isOptedOut(knex, sub.customer_id))
    }
    if (optedOut.get(sub.customer_id)) {
      // 🔑 Before the fact is even evaluated, and long before a provider is
      // reached. A withdrawn buyer's watches are evaluated for nothing.
      result.skipped.push({ subscription_id: sub.id, alert_type, reason: "opted_out" })
      continue
    }

    const { alert, reason } = await evaluate(knex, alert_type, sub, now, window_days)
    if (!alert) {
      result.skipped.push({
        subscription_id: sub.id,
        alert_type,
        reason: reason ?? "no_change",
      })
      continue
    }

    const claimed = await claimAlert(knex, alert)
    if (!claimed) {
      // The same movement, already spoken for. This is the dedupe doing its
      // job, not an error.
      result.skipped.push({ subscription_id: sub.id, alert_type, reason: "already_notified" })
      continue
    }
    result.claimed.push(alert)
  }

  return result
}

/** Both alert types, each behind its own flag. */
export const claimDueAlerts = async (
  knex: SqlRunner,
  now: Date = new Date()
): Promise<AlertRunResult> => {
  const price = await claimDueAlertsOfType(knex, "PRICE_DROP", now)
  const stock = await claimDueAlertsOfType(knex, "BACK_IN_STOCK", now)
  return {
    claimed: [...price.claimed, ...stock.claimed],
    skipped: [...price.skipped, ...stock.skipped],
    server_now: now,
  }
}
