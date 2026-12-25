/**
 * Phase 4 · deciding which deal starts are owed, and claiming the right to say so.
 *
 * ⛔⛔ NOTHING HERE SENDS ANYTHING. This module decides and records. No
 * notification module, no provider, no credential and no message renderer is
 * imported anywhere in this lane, and the scheduled-job wiring that would hand
 * claimed alerts to F-18's delivery path is deliberately outside this file
 * scope. That split is exactly what lets every rule below be proved against a
 * real database without a message leaving the building.
 *
 * ⛔ THE RULE THIS FILE EXISTS FOR: A DEAL THAT NEVER STARTS NEVER NOTIFIES.
 * The fact being announced is read from the deal's own stored instants on every
 * pass — never from a copy taken when the buyer subscribed, never from a timer,
 * and never from "it was due to start by now". A deal whose `starts_at` is
 * still ahead, or which was cancelled, deleted, un-published, made buyer-scoped
 * or whose seller closed, produces nothing, forever, however many passes run.
 *
 * The order of the gates is the design, cheapest-and-most-refusing first, and
 * is the same order `ubid-alerts/run.ts` uses:
 *
 *   1. FLAG. Off means no queries at all — an alert class nobody switched on
 *      must be indistinguishable from a quiet one, not merely unsent.
 *   2. OPT-OUT. Read BEFORE the fact is evaluated and long before anything is
 *      claimed, which is where ADR-011 §3 says a consent gate has to sit. Fails
 *      CLOSED: an unreadable preference is a withdrawal. It is the SAME
 *      `ubid_alert_preference` the Phase 3 alerts read, not a second one — a
 *      buyer who withdrew from uBid's alerts has withdrawn from this too.
 *   3. THE FACT. Has the deal GENUINELY started: `starts_at <= now` and
 *      `ends_at > now`, from the row, this pass.
 *   4. ADDRESSABILITY. No address, no promise kept, and said so rather than
 *      counted as nothing to do.
 *   5. THE DEDUPE. A unique insert. Losing it means staying quiet.
 */

import { configInt, flagFor } from "../ubid-engagement/flags"
import { isOptedOut } from "../ubid-alerts/repo"
import { dealCalendarEntry } from "./calendar"
import { claimDealStart, dueDealStartSubscriptions } from "./repo"
import type {
  DealStartAlert,
  DealStartRecipient,
  DealStartRunResult,
  DealStartSkipReason,
  SqlRunner,
} from "./types"

export const DEAL_START_FLAG = "deal_start_alerts"

/** How many watches one pass will look at, absent a flag config. */
export const DEFAULT_MAX_PER_RUN = 500

/**
 * `ubid-deal-start:<subscription>:<the deal's own starts_at, ISO, with ms>`.
 *
 * 🔑 Keyed to the START INSTANT, not to the pass. Four workers deciding the
 * same start build the same key and one of them wins the insert. A pass that
 * runs every minute for an hour after a deal opens builds that same key sixty
 * times and claims once.
 *
 * ⛔ `toISOString()` and not a seconds-truncated form: a dropped millisecond
 * would make two readings of one start look like two starts.
 */
export const dealStartDedupeKey = (
  subscription_id: string,
  started_at: Date
): string => `ubid-deal-start:${subscription_id}:${started_at.toISOString()}`

export interface DealStartDecision {
  alert: DealStartAlert | null
  reason: DealStartSkipReason | null
}

/**
 * Decide the start announcement for one watch, or decline to.
 *
 * ⛔ Nothing is written by this function. It reads the deal and answers; the
 * claim is the caller's, so a decision can be inspected in a test without a row
 * being consumed.
 */
export const dealStartAlertFor = async (
  knex: SqlRunner,
  sub: DealStartRecipient,
  now: Date = new Date()
): Promise<DealStartDecision> => {
  const entry = await dealCalendarEntry(knex, sub.price_list_id, now)

  // Gone, unpublished, buyer-scoped, missing an instant, or a seller nobody can
  // buy from. In every case there is no deal to announce the start of.
  if (!entry) {
    return { alert: null, reason: "deal_unavailable" }
  }

  // 🔑 THE FACT, from the row, this pass. An upcoming deal is the normal answer
  // and is not an error: a buyer who asked about next Tuesday is told on
  // Tuesday, and a deal that is never published is never Tuesday.
  if (entry.phase === "UPCOMING") {
    return { alert: null, reason: "not_started" }
  }

  // Over. "Your deal has started" about a finished deal is worse than silence —
  // it sends a buyer to a page that will show them "deal ended".
  if (entry.phase === "ENDED") {
    return { alert: null, reason: "already_ended" }
  }

  if (!sub.email) {
    return { alert: null, reason: "unaddressable" }
  }

  return {
    alert: {
      alert_type: "DEAL_STARTED",
      subscription_id: sub.id,
      customer_id: sub.customer_id,
      price_list_id: entry.price_list_id,
      offer_ids: entry.offer_ids,
      to: sub.email,
      // The deal's own instants. `started_at` is `starts_at`, never `now` —
      // the claim has to record WHICH start was announced.
      started_at: entry.starts_at,
      ends_at: entry.ends_at,
      dedupe_key: dealStartDedupeKey(sub.id, entry.starts_at),
    },
    reason: null,
  }
}

/**
 * A unique violation on `ubid_dsn_once_per_subscription` means this buyer has
 * already been told about a start of this deal and the window has since been
 * rescheduled — a second announcement, not a duplicate of the first.
 *
 * It is refused rather than swallowed by `ON CONFLICT`, but it must not take
 * the rest of the pass down with it: the other buyers' promises are still owed.
 */
const isSecondStartForWatch = (e: unknown): boolean => {
  const err = e as { code?: string; constraint?: string; message?: string }
  if (err?.constraint === "ubid_dsn_once_per_subscription") return true
  return err?.code === "23505" && /ubid_dsn_once_per_subscription/.test(err?.message ?? "")
}

/**
 * One pass over the live watches.
 *
 * Returns what was claimed — unsent — and every watch that produced nothing,
 * with the reason. A caller hands `claimed` to the delivery path; this function
 * neither knows nor cares whether it does.
 */
export const claimDueDealStarts = async (
  knex: SqlRunner,
  now: Date = new Date()
): Promise<DealStartRunResult> => {
  const result: DealStartRunResult = { claimed: [], skipped: [], server_now: now }

  const flag = await flagFor(knex, DEAL_START_FLAG)
  if (!flag.enabled) {
    // No queries, no rows read, nothing recorded as skipped — there is no
    // surface to be quiet about.
    return result
  }

  const limit = configInt(flag, "max_per_run", DEFAULT_MAX_PER_RUN)
  const subs = await dueDealStartSubscriptions(knex, limit)
  if (!subs.length) return result

  // One preference read per customer per pass, not one per watch: a buyer
  // watching forty deals is one person with one withdrawal.
  const optedOut = new Map<string, boolean>()

  for (const sub of subs) {
    if (!optedOut.has(sub.customer_id)) {
      optedOut.set(sub.customer_id, await isOptedOut(knex, sub.customer_id))
    }
    if (optedOut.get(sub.customer_id)) {
      // 🔑 Before the fact is even evaluated. A withdrawn buyer's watches are
      // evaluated for nothing and claim nothing, so a later opt-in cannot be
      // ambushed by a backlog of claims written while they were withdrawn.
      result.skipped.push({
        subscription_id: sub.id,
        price_list_id: sub.price_list_id,
        reason: "opted_out",
      })
      continue
    }

    const { alert, reason } = await dealStartAlertFor(knex, sub, now)
    if (!alert) {
      result.skipped.push({
        subscription_id: sub.id,
        price_list_id: sub.price_list_id,
        reason: reason ?? "not_started",
      })
      continue
    }

    let claimed = false
    try {
      claimed = await claimDealStart(knex, alert)
    } catch (e) {
      if (!isSecondStartForWatch(e)) throw e
      claimed = false
    }
    if (!claimed) {
      // The same start, already spoken for. This is the dedupe doing its job,
      // not an error.
      result.skipped.push({
        subscription_id: sub.id,
        price_list_id: sub.price_list_id,
        reason: "already_notified",
      })
      continue
    }
    result.claimed.push(alert)
  }

  return result
}
