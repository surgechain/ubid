/**
 * Handing claimed alerts to Medusa's notification module — F-18's path, reused
 * rather than rebuilt.
 *
 * ⛔ Nothing here implements delivery, retries, status tracking or idempotency.
 * The module writes its row inside a committed transaction BEFORE attempting
 * the provider and flips it to `failure` in a `finally`
 * (`@medusajs/notification/dist/services/notification-module-service.js`
 * L59-121), and `notificationProviderPlan` registers NO provider for `email`
 * without credentials — so an unconfigured deployment raises NOT_FOUND and
 * records a `failure` row rather than reporting a success nobody received.
 * That is the fail-closed property this lane depends on; do not wrap it in a
 * `catch` that turns it back into a silent success.
 *
 * 🔑 The claim is already written by the time anything reaches here. A delivery
 * failure therefore does NOT become a second message on the next pass — which
 * is the correct trade for an alert: a buyer who misses one price-drop email is
 * far better served than one who gets six.
 */

import {
  assertEmailNotFaked,
  type NotificationEnv,
} from "../../modules/ubid-notification/bootstrap"
import { buildAlertNotification, type AlertNotification } from "./message"
import { claimDueAlerts, type AlertRunResult } from "./run"
import type { DecidedAlert, SqlRunner } from "./types"

export interface AlertNotificationSink {
  createNotifications(data: AlertNotification[]): Promise<unknown>
}

export interface AlertLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export interface AlertSendDeps {
  sql: SqlRunner
  notifications: AlertNotificationSink
  logger: AlertLogger
  env: NotificationEnv
}

export interface AlertDeliveryResult {
  /** Dedupe keys handed to the notification module. */
  sent: string[]
}

/**
 * Hand a batch of already-claimed alerts over.
 *
 * One `createNotifications` call for the batch: the module writes every row in
 * a single committed transaction and aggregates provider errors, so one bad
 * address cannot lose the other rows' audit trail.
 */
export const deliverAlerts = async (
  deps: AlertSendDeps,
  alerts: DecidedAlert[]
): Promise<AlertDeliveryResult> => {
  // The production-with-a-logging-provider refusal, before anything is built:
  // a buyer recorded as notified by a provider that only writes a log line is
  // worse than a buyer not notified at all.
  assertEmailNotFaked(deps.env)

  if (!alerts.length) {
    return { sent: [] }
  }

  const payloads = alerts.map(buildAlertNotification)
  await deps.notifications.createNotifications(payloads)
  deps.logger.info(
    `ubid-alerts: ${payloads.length} alert(s) handed to the notification module: ` +
      payloads.map((p) => p.idempotency_key).join(", ")
  )
  return { sent: payloads.map((p) => p.idempotency_key) }
}

export interface AlertRunSummary extends AlertRunResult {
  sent: string[]
}

/**
 * The whole pass: decide, claim, deliver.
 *
 * 🔌 The scheduled-job / subscriber wiring that calls this is deliberately NOT
 * in this lane's file scope. A caller resolves `PG_CONNECTION`,
 * `Modules.NOTIFICATION` and `LOGGER` exactly as
 * `subscribers/order-confirmation-notify.ts` does, and calls this.
 */
export const runAlerts = async (
  deps: AlertSendDeps,
  now: Date = new Date()
): Promise<AlertRunSummary> => {
  const decided = await claimDueAlerts(deps.sql, now)
  const { sent } = await deliverAlerts(deps, decided.claimed)
  return { ...decided, sent }
}
