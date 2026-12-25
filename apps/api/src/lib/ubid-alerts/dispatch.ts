/**
 * Phase 10 · THE THING THAT WAS MISSING. One pass that drains every claimed
 * alert this build produces and hands it to F-18's notification module.
 *
 * 🚨 WHAT WAS ACTUALLY WRONG. Phase 3 built price-drop and back-in-stock
 * alerts, Phase 4 built deal-start alerts, and `grep -rn ubid-alerts` found
 * exactly four callers in the monorepo: three store routes that subscribe,
 * cancel and read a preference, and `ubid-calendar/notify.ts` importing
 * `isOptedOut`. `runAlerts` (`send.ts`), `deliverAlerts` and
 * `claimDueDealStarts` had NO caller outside their own tests. Every rule in
 * those modules worked; no buyer could ever have received anything, because
 * nothing ran them. This module and `jobs/ubid-alert-dispatch.ts` are the whole
 * of the fix.
 *
 * ⛔ IT DOES NOT BUILD A SECOND MAILER. `createNotifications` on Medusa's
 * notification module is the only delivery path, reached for the Phase 3 alerts
 * through `deliverAlerts` in `send.ts`, unchanged. Registration fails closed
 * without credentials (`modules/ubid-notification/bootstrap.ts` —
 * `notificationProviderPlan` registers NO provider for `email` unless
 * `UBID_ENABLE_EMAIL_NOTIFICATIONS === 'true'` with both SendGrid values), so
 * an unconfigured deployment raises NOT_FOUND and the module records a
 * `failure` row rather than reporting a success nobody received. That is the
 * property the tests rely on: they assert the CLAIM ROW, never a delivery.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 🔑 HOW THE DEDUPE HOLDS ACROSS RUNS, which is the only interesting question
 * about a dispatcher.
 *
 * There is no "sent" column anywhere in this design and there must not be. The
 * three claim tables are append-only by trigger, and the CLAIM IS THE RECORD:
 * `claimAlert` / `claimDealStart` / `claimCartReminder` each do
 * `INSERT … ON CONFLICT (dedupe_key) DO NOTHING … RETURNING id` and answer
 * `true` only to the caller whose insert actually landed. Delivery is handed
 * ONLY the rows this pass claimed. A second pass over the same price movement
 * builds the same `dedupe_key`, collides, is told `false`, reports
 * `already_notified`, and never reaches `createNotifications`. Two workers
 * racing — Medusa v2 schedules a job on every worker, so that is the normal
 * case — resolve the same way, in the index, not in application code.
 *
 * Belt and braces: the `idempotency_key` on each payload IS that same
 * `dedupe_key`, so the notification module's own idempotency agrees with
 * uBid's instead of being a second opinion that can disagree.
 *
 * That makes the trade explicit: a delivery that fails is NOT retried into a
 * second message. For an alert that is the right trade — a buyer who misses one
 * price-drop email is far better served than one who gets six — and the failure
 * is on the record as the module's own `failure` row.
 * ─────────────────────────────────────────────────────────────────────────
 *
 * ⛔ EVERY LANE IS INDEPENDENT. Each is behind its own flag (all default OFF,
 * all failing closed through `flagFor`), and each is wrapped so that one lane's
 * exception is logged and the others still run. A broken deal-start query must
 * not cost a buyer their restock alert, and nothing here is on a browsing or
 * checkout path at all — this is a scheduled pass that reads carts and
 * subscriptions and writes only to its own claim tables.
 */

import {
  assertEmailNotFaked,
  type NotificationEnv,
} from "../../modules/ubid-notification/bootstrap"
import { claimDueDealStarts } from "../ubid-calendar/notify"
import type { DealStartAlert } from "../ubid-calendar/types"
import {
  claimDueCartReminders,
  type CartReminderAlert,
} from "./abandoned-cart"
import {
  buildCartReminderNotification,
  buildDealStartNotification,
  type CartReminderNotification,
  type DealStartNotification,
} from "./dispatch-message"
import type { AlertNotification } from "./message"
import { deliverAlerts, type AlertLogger } from "./send"
import { claimDueAlerts } from "./run"
import type { SqlRunner } from "./types"

export type DispatchNotification =
  | AlertNotification
  | DealStartNotification
  | CartReminderNotification

/** Medusa's notification module, narrowed to the one method this uses. */
export interface DispatchSink {
  createNotifications(data: DispatchNotification[]): Promise<unknown>
}

export interface DispatchDeps {
  sql: SqlRunner
  notifications: DispatchSink
  logger: AlertLogger
  env: NotificationEnv
}

/** What one lane did. `sent` holds dedupe keys, never addresses. */
export interface LaneResult {
  lane: string
  claimed: number
  sent: string[]
  skipped: number
  /** Set when the lane threw. The other lanes still ran. */
  failed?: string
}

export interface DispatchResult {
  server_now: Date
  lanes: LaneResult[]
  /** Every dedupe key handed to the notification module this pass. */
  sent: string[]
}

/**
 * Run one lane, and never let it take the pass down.
 *
 * A lane that throws AFTER claiming has burned those claims — see the dedupe
 * note above; that is the deliberate trade and the reason the error is logged
 * at `error` rather than swallowed quietly.
 */
const lane = async (
  deps: DispatchDeps,
  name: string,
  run: () => Promise<{ claimed: number; sent: string[]; skipped: number }>
): Promise<LaneResult> => {
  try {
    const { claimed, sent, skipped } = await run()
    return { lane: name, claimed, sent, skipped }
  } catch (e) {
    const failed = e instanceof Error ? e.message : String(e)
    deps.logger.error(
      `[ubid-alerts] dispatch lane '${name}' FAILED: ${failed}. ` +
        `Any alert this lane had already claimed will not be retried — the claim is the dedupe.`
    )
    return { lane: name, claimed: 0, sent: [], skipped: 0, failed }
  }
}

/**
 * Price drops and restocks, through the Phase 3 path, unchanged.
 *
 * `claimDueAlerts` applies its own two flags, the visibility gate, the opt-out
 * (before any claim) and the dedupe; `deliverAlerts` renders and hands over.
 * Nothing is reimplemented here.
 */
const priceAndStockLane = async (deps: DispatchDeps, now: Date) => {
  const decided = await claimDueAlerts(deps.sql, now)
  const { sent } = await deliverAlerts(
    { sql: deps.sql, notifications: deps.notifications, logger: deps.logger, env: deps.env },
    decided.claimed
  )
  return { claimed: decided.claimed.length, sent, skipped: decided.skipped.length }
}

/**
 * Deal starts, through Phase 4's claim and this lane's renderer.
 *
 * `ubid-calendar` deliberately imports no notification module, so the payload
 * is built here rather than there. The claim, the flag, the opt-out and the
 * "a deal that never starts never notifies" rule are all `claimDueDealStarts`'s
 * and are not restated.
 */
const dealStartLane = async (deps: DispatchDeps, now: Date) => {
  const decided = await claimDueDealStarts(deps.sql, now)
  const payloads = decided.claimed.map((alert: DealStartAlert) =>
    buildDealStartNotification(alert, now)
  )
  if (payloads.length) {
    // One call for the batch: the module writes every row in a single committed
    // transaction and aggregates provider errors, so one bad address cannot
    // lose the other rows' audit trail.
    await deps.notifications.createNotifications(payloads)
    deps.logger.info(
      `[ubid-alerts] ${payloads.length} deal-start alert(s) handed to the notification module: ` +
        payloads.map((p) => p.idempotency_key).join(", ")
    )
  }
  return {
    claimed: decided.claimed.length,
    sent: payloads.map((p) => p.idempotency_key),
    skipped: decided.skipped.length,
  }
}

/** Abandoned-cart reminders. Bounded at both ends — see `abandoned-cart.ts`. */
const cartReminderLane = async (deps: DispatchDeps, now: Date) => {
  const decided = await claimDueCartReminders(deps.sql, now)
  const payloads = decided.claimed.map((alert: CartReminderAlert) =>
    buildCartReminderNotification(alert)
  )
  if (payloads.length) {
    await deps.notifications.createNotifications(payloads)
    deps.logger.info(
      `[ubid-alerts] ${payloads.length} abandoned-cart reminder(s) handed to the notification module: ` +
        payloads.map((p) => p.idempotency_key).join(", ")
    )
  }
  return {
    claimed: decided.claimed.length,
    sent: payloads.map((p) => p.idempotency_key),
    skipped: decided.skipped.length,
  }
}

/**
 * The whole pass.
 *
 * 🔑 `assertEmailNotFaked` runs FIRST, before any lane and therefore before
 * anything is claimed. `deliverAlerts` also asserts it, but it does so after
 * `claimDueAlerts` has already written rows — on a production deployment
 * pointed at the logging provider that would burn a claim per buyer and then
 * throw, and those buyers would never be alerted again. Refusing up front costs
 * nothing and claims nothing.
 */
export const dispatchAlerts = async (
  deps: DispatchDeps,
  now: Date = new Date()
): Promise<DispatchResult> => {
  assertEmailNotFaked(deps.env)

  const lanes: LaneResult[] = [
    await lane(deps, "price-and-stock", () => priceAndStockLane(deps, now)),
    await lane(deps, "deal-start", () => dealStartLane(deps, now)),
    await lane(deps, "abandoned-cart", () => cartReminderLane(deps, now)),
  ]

  return {
    server_now: now,
    lanes,
    sent: lanes.flatMap((l) => l.sent),
  }
}
