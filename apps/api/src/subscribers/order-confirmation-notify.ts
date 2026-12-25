import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"

import { orderIdsFromEvent } from "../lib/ubid-notifications/payload"
import { sendOrderConfirmations } from "../lib/ubid-notifications/send"
import type { NotificationSink, SendLogger } from "../lib/ubid-notifications/send"
import type { SqlRunner } from "../lib/ubid-notifications/types"

/**
 * Buyer order confirmation.
 *
 * 🔑 Keyed to `order.placed`, which is the event this build actually emits.
 * Medusa ships a confirmation subscriber keyed to `order.created`
 * (`@medusajs/medusa/dist/subscribers/configurable-notifications.js` L8-19);
 * `order.created` is emitted nowhere in this monorepo, so it cannot fire here
 * at all. Configuring an email provider without this file sends exactly zero
 * confirmations.
 *
 * 🔑 CORRECTED 2026-12-25: this comment used to add that the payload "is an
 * array". At the subscriber it is not. `emitEventStep` fans an array out into
 * one message per element (`core-flows` 2.18.0 `emit-event.js` L53-63), so a
 * two-seller cart delivers `order.placed` TWICE with a single `{ id }` each.
 * The handler is unaffected because `orderIdsFromEvent` accepts both shapes,
 * but the claim was false and is the kind of prose F-40 exists to catch.
 *
 * ⛔ Do not add `order-group.placed` here. Nothing emits it — the order-group
 * event is `order_group.created` (`packages/core/src/workflows/events.ts` L16),
 * and the dead key already in `price-proposal-consume.ts` L36 is what that
 * mistake looks like in production.
 */
export default async function orderConfirmationNotify({
  event,
  container,
}: SubscriberArgs<unknown>) {
  const orderIds = orderIdsFromEvent(event.data)
  if (!orderIds.length) {
    return
  }

  await sendOrderConfirmations(
    {
      sql: container.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION),
      notifications: container.resolve<NotificationSink>(Modules.NOTIFICATION),
      logger: container.resolve<SendLogger>(ContainerRegistrationKeys.LOGGER),
      env: process.env,
    },
    orderIds
  )
}

export const config: SubscriberConfig = { event: "order.placed" }
