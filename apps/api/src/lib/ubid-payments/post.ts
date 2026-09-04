/**
 * Posting worker: inbox -> ledger (ADR-009 §4.3).
 *
 * Everything money-shaped it does is delegated to the frozen core in
 * `ubid-ledger`. This file decides WHEN to post; it never decides how much.
 *
 * Retry semantics are the interesting part. A failure leaves the event PENDING
 * so the next sweep tries again, because the most common "failure" is not an
 * error at all -- it is a refund that arrived before its capture and is simply
 * not postable yet. Ordering is recovered by retrying, never by assuming.
 */

import { allocate, type AllocationInput } from "../ubid-ledger/allocation"
import { recordCapture, recordRefund } from "../ubid-ledger/service"
import { failPayout, settlePayout } from "../ubid-ledger/payout"
import { toMinor } from "../ubid-ledger/money"
import * as inbox from "./inbox"
import { translate } from "./translate"
import type { NormalisedEvent, PaymentEventRow } from "./types"

export class PostingRefused extends Error {}

/**
 * Supplies the order economics for a captured payment.
 *
 * Injected rather than imported so the worker can be tested without the whole
 * Medusa container, and so the source of allocation stays visibly separate from
 * the provider event.
 */
export type AllocationLoader = (event: NormalisedEvent) => Promise<AllocationInput | null>

export type PostOutcome = {
  status: "POSTED" | "PENDING" | "IGNORED" | "REFUSED"
  entries: number
  reason?: string
}

export const postEvent = async (
  knex: any,
  row: PaymentEventRow,
  loadAllocation: AllocationLoader
): Promise<PostOutcome> => {
  // Belt and braces: the DDL already refuses to mark an unverified event
  // POSTED, but an unverified row should never even be attempted.
  if (!row.signature_verified) {
    await inbox.markFailed(knex, row.id, "signature not verified", true)
    return { status: "REFUSED", entries: 0, reason: "signature not verified" }
  }

  const event = translate(row.provider, row.event_type, row.payload)

  if (event.kind === "IGNORED") {
    await inbox.markIgnored(knex, row.id, `no money meaning for '${row.event_type}'`)
    return { status: "IGNORED", entries: 0 }
  }
  if (!event.reference_id) {
    // Without the provider's reference there is no idempotency anchor, so
    // posting could duplicate on redelivery. Refuse rather than invent a key.
    await inbox.markFailed(knex, row.id, "event carries no provider reference id", true)
    return { status: "REFUSED", entries: 0, reason: "no reference id" }
  }

  try {
    let written = 0

    if (event.kind === "CAPTURE_SUCCEEDED") {
      const input = await loadAllocation(event)
      if (!input) {
        // The orders are not visible yet. Genuinely retryable.
        throw new Error("order economics not available for this capture yet")
      }
      const allocation = allocate(input)
      written = (await recordCapture(knex, allocation, event.reference_id)).length
    } else if (event.kind === "REFUND_SUCCEEDED" || event.kind === "CHARGEBACK") {
      if (!event.seller_id || !event.order_id || !event.amount) {
        throw new PostingRefused(
          "refund event does not name a seller, an order and an amount; it cannot be attributed"
        )
      }
      const currency = event.currency_code ?? "php"
      written = (
        await recordRefund(knex, {
          seller_id: event.seller_id,
          order_id: event.order_id,
          order_group_id: event.order_group_id ?? null,
          payment_id: event.payment_id ?? null,
          currency_code: currency,
          amount_minor: toMinor(event.amount, currency),
          refund_id: event.reference_id,
          kind: event.kind === "CHARGEBACK" ? "CHARGEBACK" : "REFUND",
        })
      ).length
    } else if (event.kind === "PAYOUT_SUCCEEDED" || event.kind === "PAYOUT_FAILED") {
      if (!event.seller_id || !event.amount) {
        throw new PostingRefused("payout event does not name a seller and an amount")
      }
      const currency = event.currency_code ?? "php"
      const args = {
        seller_id: event.seller_id,
        currency_code: currency,
        amount_minor: toMinor(event.amount, currency),
        payout_id: event.payout_id ?? event.reference_id,
      }
      written = (
        event.kind === "PAYOUT_SUCCEEDED"
          ? await settlePayout(knex, args)
          : await failPayout(knex, args)
      ).length
    }

    await inbox.markPosted(knex, row.id)
    return { status: "POSTED", entries: written }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // A refusal is terminal and needs a human; anything else stays PENDING,
    // because the usual cause is an event that arrived before its predecessor.
    const terminal = err instanceof PostingRefused
    await inbox.markFailed(knex, row.id, message, terminal)
    return { status: terminal ? "REFUSED" : "PENDING", entries: 0, reason: message }
  }
}

/**
 * Work the inbox. This is the reconciliation sweep's engine and the normal
 * posting path both -- there is deliberately only one way entries get written.
 */
export const postPending = async (
  knex: any,
  loadAllocation: AllocationLoader,
  limit = 100
): Promise<{ posted: number; pending: number; ignored: number; refused: number }> => {
  const rows = await inbox.pending(knex, limit)
  const tally = { posted: 0, pending: 0, ignored: 0, refused: 0 }

  for (const row of rows) {
    const outcome = await postEvent(knex, row, loadAllocation)
    if (outcome.status === "POSTED") tally.posted++
    else if (outcome.status === "IGNORED") tally.ignored++
    else if (outcome.status === "REFUSED") tally.refused++
    else tally.pending++
  }

  return tally
}
