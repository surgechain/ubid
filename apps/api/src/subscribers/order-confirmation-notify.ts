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
 * `order.created` is emitted nowhere in this monorepo, and the payload Mercur
 * does emit is an array, which that subscriber's `pickValueFromObject(
 * "order.email", …)` cannot address either. Configuring an email provider
 * without this file sends exactly zero confirmations.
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
