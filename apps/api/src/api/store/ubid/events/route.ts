import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import type { SqlRunner } from "../../../../lib/ubid-engagement/types"
import { recordingEnabled } from "../../../../workflows/hooks/engagement-recording"
import {
  parseViewRequest,
  recordProductView,
  viewLimits,
  type ViewRefusal,
} from "./view"

/**
 * POST /store/ubid/events — report one PRODUCT_VIEW.
 *
 * ⛔ THE ONLY CLIENT-REPORTED EVENT IN THE ENGINE, and the report says so out
 * loud: a view exists only in a browser, so uBid has no row of its own to count
 * and takes the caller's word for it. A caller holding a storefront session CAN
 * farm this. view.ts holds the limits and the reasoning; this file is the
 * transport.
 *
 * ADD_TO_CART deliberately does NOT have an endpoint here. It is observed
 * server-side from `cart_line_item` by
 * src/workflows/hooks/record-add-to-cart.ts, and an endpoint that let a client
 * assert one would be a hole straight through to the "add to cart" mission.
 *
 * Status codes a storefront can act on:
 *   202 recorded, or accepted-and-already-counted (a repeat inside the window)
 *   400 malformed, unsupported type, or no way to attribute the event
 *   404 the ref is not a published product
 *   429 this actor has reported too many views this hour
 *
 * There is no 5xx path: recording must never break browsing, so every failure
 * — a dead flag table, a failed count, an insert that was refused — comes back
 * as 202 `{ recorded: false }`. A storefront must not retry on that; the event
 * is gone and a gap in a shelf is the accepted cost.
 */

/** 🔑 Identity comes from the authenticated context. `body.customer_id` is never read. */
const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

const STATUS: Record<ViewRefusal, number> = {
  FEATURE_OFF: 202,
  UNSUPPORTED_TYPE: 400,
  UNSUPPORTED_REF_TYPE: 400,
  BAD_REF: 400,
  UNATTRIBUTABLE: 400,
  UNKNOWN_PRODUCT: 404,
  RATE_LIMITED: 429,
  NOT_RECORDED: 202,
}

const MESSAGE: Record<ViewRefusal, string> = {
  FEATURE_OFF: "Not recorded.",
  UNSUPPORTED_TYPE:
    "type must be 'PRODUCT_VIEW'. No other event type may be reported by a client.",
  UNSUPPORTED_REF_TYPE: "ref_type must be 'product'.",
  BAD_REF: "ref_id is required and must name a product.",
  UNATTRIBUTABLE:
    "Sign in or send a session_ref — an event that cannot be attributed cannot be capped.",
  UNKNOWN_PRODUCT: "No published product with that id.",
  RATE_LIMITED: "Too many views reported. Try again later.",
  NOT_RECORDED: "Not recorded.",
}

export const POST = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  try {
    const knex = req.scope.resolve<SqlRunner>(
      ContainerRegistrationKeys.PG_CONNECTION
    )

    // The flag gate comes first, so a switched-off engine reads nothing at all
    // — not the catalogue, not the event table. Same shape as a quiet success.
    if (!(await recordingEnabled(knex))) {
      return res.status(202).json({ enabled: false, recorded: false })
    }

    const parsed = parseViewRequest(req.body, {
      customer_id: customerOf(req),
    })
    if (!parsed.ok) {
      return res
        .status(STATUS[parsed.refusal])
        .json({ recorded: false, refusal: parsed.refusal, message: MESSAGE[parsed.refusal] })
    }

    const limits = await viewLimits(knex)
    const outcome = await recordProductView(knex, parsed.view, limits)

    if (outcome.refusal) {
      return res.status(STATUS[outcome.refusal]).json({
        enabled: true,
        recorded: false,
        refusal: outcome.refusal,
        message: MESSAGE[outcome.refusal],
      })
    }

    // `recorded: false` with no refusal is the repeat-window case: the view was
    // real and is already counted. The storefront should not retry it.
    return res.status(202).json({
      enabled: true,
      recorded: outcome.recorded,
      duplicate: !outcome.recorded,
    })
  } catch {
    // 🔑 There is no path from a recording problem to a broken page.
    return res.status(202).json({ recorded: false })
  }
}
