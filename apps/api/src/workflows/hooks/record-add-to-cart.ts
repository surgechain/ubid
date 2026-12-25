/**
 * ADD_TO_CART, recorded server-side, from the row rather than from the client.
 *
 * ── Why THIS hook ──────────────────────────────────────────────────────────
 *
 * The obvious seam is `addToCartWorkflow`. It cannot be used: both of its
 * hooks are already consumed by Mercur itself —
 * packages/core/src/workflows/cart/hooks registers `validate` (offer inventory)
 * and `setPricingContext` (offer pricing + accepted price proposals) — and
 * @medusajs/workflows-sdk's create-hook.js throws
 * "Cannot define multiple hook handlers for the <name> hook" on a second
 * registration. The same is true of `updateLineItemInCartWorkflow` (both taken)
 * and `refreshCartItemsWorkflow` (setPricingContext and
 * beforeRefreshingPaymentCollection, both taken). Registering a second handler
 * on any of those does not fail quietly — it takes the marketplace's cart down
 * at boot.
 *
 * `updateCartPromotionsWorkflow.hooks.validate` is free, and in core-flows
 * 2.18.0 it is reached by every path that can put a line item on a cart:
 *
 *   * createCartWorkflow — runs it after `createCartsStep`, so a cart created
 *     WITH items is covered.
 *   * refreshCartItemsWorkflow — runs it unconditionally, and is itself run as
 *     a step by addToCartWorkflow (after createLineItemsStep /
 *     updateLineItemsStep), updateLineItemInCartWorkflow, deleteLineItemsWorkflow,
 *     addShippingMethodToCartWorkflow, transferCartCustomerWorkflow and
 *     updateCartWorkflow.
 *
 * Those two are the only callers (grep `updateCartPromotionsWorkflow.runAsStep`
 * in core-flows), and between them they are downstream of every line-item
 * write. A route would have covered one entry point; this covers the write.
 *
 * ── Why a broad seam is still an exact count ───────────────────────────────
 *
 * Because the handler does not believe the hook. It takes only the cart id and
 * then asks `cart_line_item` which lines actually exist, when they were
 * created, and which have already been attributed. Firing on a shipping-method
 * change or a quantity edit therefore records nothing: there is no new row.
 * See engagement-recording.ts.
 *
 * ── Why it cannot break a cart ─────────────────────────────────────────────
 *
 * The hook is named `validate` and a throw inside it fails the cart. So the
 * handler's whole body is inside one try/catch that returns normally, every
 * read it makes swallows its own failure, and `recordEvent` returns false
 * rather than throwing. There is no path from a recording problem to a buyer
 * who cannot add to cart. The registration test drives the handler with a
 * runner that throws on every statement and asserts it resolves.
 *
 * ⛔ Do not add validation logic to this handler. If uBid ever needs to REFUSE
 * a promotion, that refusal needs this hook and must not share a file with a
 * recorder that is forbidden to throw.
 */

import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { StepResponse } from "@medusajs/framework/workflows-sdk"
import { updateCartPromotionsWorkflow } from "@medusajs/medusa/core-flows"

import type { SqlRunner } from "../../lib/ubid-engagement/types"
import {
  cartIdFrom,
  forgetCartAdds,
  recordCartAdds,
  recordingEnabled,
} from "./engagement-recording"

const sqlRunner = (container: MedusaContainer): SqlRunner =>
  container.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)

/** What the compensation needs to undo this pass, and nothing else. */
export interface RecordedAdds {
  line_item_ids: string[]
}

export const recordCartAddsHook = async (
  payload: unknown,
  { container }: { container: MedusaContainer }
): Promise<StepResponse<void, RecordedAdds> | void> => {
  try {
    const cart_id = cartIdFrom(payload)
    if (!cart_id) return

    const knex = sqlRunner(container)
    if (!(await recordingEnabled(knex))) return

    const line_item_ids = await recordCartAdds(knex, cart_id)
    if (!line_item_ids.length) return

    return new StepResponse<void, RecordedAdds>(undefined, { line_item_ids })
  } catch {
    // 🔑 Recording can never break a cart. Returning normally here is the whole
    // contract of this file.
    return
  }
}

/**
 * Compensation: the workflow failed after the line items were created and
 * Medusa has deleted them again, so the adds never happened. Remove exactly
 * the events this pass wrote — leaving them would let a cart that was rolled
 * back rank a shelf.
 */
export const forgetCartAddsHook = async (
  recorded: RecordedAdds | undefined,
  { container }: { container: MedusaContainer }
): Promise<void> => {
  try {
    if (!recorded?.line_item_ids?.length) return
    await forgetCartAdds(sqlRunner(container), recorded.line_item_ids)
  } catch {
    // A failed compensation must not mask the failure being compensated.
    return
  }
}

updateCartPromotionsWorkflow.hooks.validate(
  recordCartAddsHook,
  forgetCartAddsHook
)
