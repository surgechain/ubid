/**
 * Hands buyer confirmations to Medusa's notification module.
 *
 * Nothing here implements delivery, idempotency or status tracking: the module
 * writes the row inside a committed transaction BEFORE attempting delivery and
 * flips it to `failure` in a `finally`
 * (`@medusajs/notification/dist/services/notification-module-service.js`
 * L59-121). That property is why `notification = 0` against 62 live orders
 * proved the call had never been made, and it is preserved here — a
 * confirmation uBid decided to send leaves a row even when sending fails.
 *
 * Consequently this function must NOT swallow. The two existing call sites in
 * the monorepo are the counter-example: one throws out of a workflow, the other
 * catches into `logger.warn` after burning a 15-minute throttle.
 */

import { assertEmailNotFaked, type NotificationEnv } from "../../modules/ubid-notification/bootstrap"
import { buildOrderConfirmation } from "./order-confirmation"
import { loadOrderConfirmationFacts } from "./repo"
import type { OrderConfirmationNotification, SqlRunner } from "./types"

export interface NotificationSink {
  createNotifications(data: OrderConfirmationNotification[]): Promise<unknown>
}

export interface SendLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export interface SendDeps {
  sql: SqlRunner
  notifications: NotificationSink
  logger: SendLogger
  env: NotificationEnv
}

export interface SendResult {
  sent: string[]
  unsendable: Array<{ order_id: string; reason: string }>
}

export const sendOrderConfirmations = async (
  deps: SendDeps,
  orderIds: string[]
): Promise<SendResult> => {
  assertEmailNotFaked(deps.env)

  if (!orderIds.length) {
    return { sent: [], unsendable: [] }
  }

  const payloads: OrderConfirmationNotification[] = []
  const unsendable: SendResult["unsendable"] = []

  for (const order_id of orderIds) {
    try {
      payloads.push(buildOrderConfirmation(await loadOrderConfirmationFacts(deps.sql, order_id)))
    } catch (error) {
      unsendable.push({
        order_id,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (payloads.length) {
    // One call for the whole split: the module writes every row in a single
    // committed transaction and aggregates delivery errors, so a provider
    // failure on one order cannot lose the others' audit rows.
    await deps.notifications.createNotifications(payloads)
    deps.logger.info(
      `ubid-notifications: order confirmation created for ${payloads.length} order(s): ${payloads
        .map((p) => p.resource_id)
        .join(", ")}`
    )
  }

  if (unsendable.length) {
    // Raised after the sendable ones are handed over, so one unaddressable
    // order in a split cart cannot silence the rest. The idempotency key makes
    // the bus redelivery that follows a no-op for anything already sent.
    throw new Error(
      `ubid-notifications: ${unsendable.length} order(s) could not be confirmed — ` +
        unsendable.map((u) => `${u.order_id}: ${u.reason}`).join("; ")
    )
  }

  return { sent: payloads.map((p) => p.resource_id), unsendable }
}
