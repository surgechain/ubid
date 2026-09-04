import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaContainer } from "@medusajs/framework/types"

import { createAllocationLoader } from "../lib/ubid-ledger/allocation-loader"
import { postPending } from "../lib/ubid-payments/post"

/**
 * The reconciliation sweep (ADR-009 §6, closing F-26).
 *
 * This is NOT the "capture-check every 15 minutes" job the old documentation
 * described, and it is not a poll for new payments. Posting is event-driven:
 * the webhook subscriber posts as soon as an event is verified and durable.
 *
 * This exists for the gap that push alone cannot cover. The provider retries a
 * failed webhook for 24 hours and never retries one it marked Timeout, so after
 * that window a genuine payment can exist at the provider with no event ever
 * delivered — and an event that arrived out of order sits PENDING until the
 * thing it depends on lands. Both need someone to come back and try again.
 *
 * It is deliberately safe to run at any frequency: every posting path is
 * idempotent, so a sweep that overlaps the subscriber, or itself, writes
 * nothing twice.
 */
export default async function ubidPaymentSweep(container: MedusaContainer) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const query = container.resolve(ContainerRegistrationKeys.QUERY)

  const tally = await postPending(knex, createAllocationLoader(query))

  if (tally.posted || tally.refused) {
    logger.info(
      `[ubid-payments] sweep posted=${tally.posted} pending=${tally.pending} ignored=${tally.ignored} refused=${tally.refused}`
    )
  }

  // A refusal is not a retry candidate — it needs a person. Say so loudly
  // rather than letting it accumulate silently in a status column.
  if (tally.refused) {
    logger.error(
      `[ubid-payments] ${tally.refused} provider event(s) REFUSED and will not be retried. Inspect ubid_payment_event where status='REFUSED'.`
    )
  }
}

export const config = {
  name: "ubid-payment-sweep",
  // Frequent enough that a stranded event is caught in minutes, not hours;
  // cheap because it does nothing when the inbox is empty.
  schedule: "*/5 * * * *",
}
