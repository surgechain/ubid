import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import * as inbox from "../../../../../lib/ubid-payments/inbox"
import {
  WebhookAuthError,
  WebhookConfigError,
  verifyWebhook,
} from "../../../../../lib/ubid-payments/signature"

/**
 * POST /ubid/payments/webhook/:provider — the only thing allowed to put money
 * into the uBid ledger (ADR-009 §4).
 *
 * This handler does the least work that makes an event durable, and then
 * answers. It deliberately does NOT post to the ledger.
 *
 * That is not an optimisation. Xendit marks an event failed if there is no
 * response within 30 seconds and does not retry anything it marked Timeout, so
 * a slow ledger write would not delay a payment — it would permanently destroy
 * one. Persisting first and posting afterwards means "we answered 200" and "we
 * have the event" are the same fact.
 *
 * A redelivery is normal provider behaviour, not an error: it collides on
 * UNIQUE(provider, provider_event_id), is acknowledged, and is not acted on
 * twice. Answering anything but 200 to a duplicate would make the provider
 * resend it forever.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const provider = String(req.params.provider || "")
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const raw: Buffer | undefined = (req as unknown as { rawBody?: Buffer }).rawBody
  const payload = (req.body ?? {}) as Record<string, unknown>

  try {
    verifyWebhook({
      provider,
      headers: req.headers as Record<string, string | string[] | undefined>,
      rawBody: raw ? raw.toString("utf8") : JSON.stringify(payload),
      secrets: process.env,
    })
  } catch (err) {
    if (err instanceof WebhookConfigError) {
      // Ours, not theirs. 500 so the provider retries while we fix it, rather
      // than 401 which would let it give up on a genuine event.
      return res.status(500).json({ message: "webhook verification unavailable" })
    }
    if (err instanceof WebhookAuthError) {
      // No detail: a precise error is a hint to whoever is probing.
      return res.status(401).json({ message: "unauthorized" })
    }
    throw err
  }

  const providerEventId =
    (payload.id as string) ||
    ((payload.data as Record<string, unknown> | undefined)?.id as string) ||
    (req.headers["x-callback-id"] as string) ||
    ""

  const eventType =
    (payload.event as string) ||
    ((payload.data as Record<string, unknown> | undefined)?.type as string) ||
    (payload.status as string) ||
    "unknown"

  if (!providerEventId) {
    // Without the provider's id a redelivery is unrecognisable, so accepting
    // this would mean accepting unbounded duplicates. Refuse loudly.
    return res.status(400).json({ message: "event has no id" })
  }

  const { accepted } = await inbox.record(knex, {
    provider,
    provider_event_id: providerEventId,
    event_type: eventType,
    payload,
    signature_verified: true,
  })

  if (accepted) {
    // Hand posting to a subscriber rather than doing it here. Emitting cannot
    // lose the event -- it is already durable in the inbox, and the sweep picks
    // up anything the subscriber misses -- but doing the work inline could,
    // because the provider abandons an event it had to wait 30 seconds for.
    const events = req.scope.resolve(Modules.EVENT_BUS)
    await events.emit({
      name: "ubid.payment_event.received",
      data: { provider, provider_event_id: providerEventId },
    })
  }

  return res.status(200).json({ received: true, duplicate: !accepted })
}
