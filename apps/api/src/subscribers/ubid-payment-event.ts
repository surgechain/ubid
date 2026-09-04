import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { createAllocationLoader } from "../lib/ubid-ledger/allocation-loader"
import { postEvent } from "../lib/ubid-payments/post"
import { byProviderEventId } from "../lib/ubid-payments/inbox"

/**
 * Posts a verified provider event to the ledger (ADR-009 §4.2).
 *
 * The webhook route deliberately does not do this inline: the provider gives us
 * 30 seconds and does not retry an event it timed out on, so the route makes
 * the event durable and answers. Posting happens here, off the request path,
 * where taking a moment costs nothing.
 *
 * Failure here is not data loss. The event is already in the inbox; a failed
 * post leaves it PENDING and the sweep retries it.
 */
export default async function ubidPaymentEventReceived({
  event,
  container,
}: SubscriberArgs<{ provider: string; provider_event_id: string }>) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const query = container.resolve(ContainerRegistrationKeys.QUERY)

  const row = await byProviderEventId(knex, event.data.provider, event.data.provider_event_id)
  if (!row || row.status !== "PENDING") {
    return
  }

  const outcome = await postEvent(knex, row, createAllocationLoader(query))

  if (outcome.status === "REFUSED") {
    logger.error(
      `[ubid-payments] event ${row.provider}/${row.provider_event_id} REFUSED: ${outcome.reason}`
    )
  } else if (outcome.status === "PENDING") {
    // Ordinary and expected — an event that arrived before what it depends on.
    logger.info(
      `[ubid-payments] event ${row.provider}/${row.provider_event_id} not yet postable: ${outcome.reason}`
    )
  }
}

export const config: SubscriberConfig = {
  event: "ubid.payment_event.received",
  context: { subscriberId: "ubid-payment-event-posting" },
}
