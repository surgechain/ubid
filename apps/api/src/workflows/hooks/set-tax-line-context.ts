/**
 * The tax hooks. This is the only place uBid's VAT rulings reach a buyer.
 *
 * `setTaxLineContext` is exposed by all three workflows in @medusajs/core-flows
 * 2.18.0 that reach `getItemTaxLinesStep`, and therefore by all three that can
 * write a tax line:
 *
 *   * updateTaxLinesWorkflow — the cart force-refresh path and the Calculate
 *     Taxes store route. Payload: `{ cart, items, shipping_methods }`.
 *   * upsertTaxLinesWorkflow — the incremental cart path, taken when an item or
 *     a shipping method changes. Payload: `{ cart, items, shipping_methods }`.
 *   * updateOrderTaxLinesWorkflow — the ORDER path: createOrderWorkflow, draft
 *     orders, order-edit add-item, order-edit/claim/exchange/return shipping
 *     methods. Payload: `{ order, items, shipping_methods }`.
 *
 * In each it is a real step, registered after the cart or order has been fetched
 * with its shipping address and before getItemTaxLinesStep resolves
 * @medusajs/tax's getTaxLines, so a throw here fails the workflow and no tax
 * line is written at all.
 *
 * That ordering is the whole point. Upstream has two silent-zero paths — no
 * parent tax region returns [], and a region with no rate returns [] — and both
 * render as "₱0.00 VAT" on an invoice, indistinguishable from a ruled
 * zero-rated sale. Refusing before getTaxLines is reached turns both of them
 * into a loud failure for any jurisdiction uBid governs, and leaves every
 * ungoverned jurisdiction exactly as it was.
 *
 * ── Two handlers, not one ─────────────────────────────────────────────────
 *
 * The order workflow gets its OWN handler and its own subject reader. Reusing
 * the cart handler there would register successfully, run on every order, and
 * refuse nothing: it destructures `{ cart }`, the order payload has no `cart`,
 * and `cartTaxSubject(undefined)` yields `country_code: ""`, which the
 * governance check treats as "not addressed yet" and returns on. A guard that
 * is registered, runs, and never fires is worse than no guard, because it reads
 * as covered. See apps/api/src/lib/ubid-tax/order.ts.
 *
 * Only one handler may be registered per hook per workflow
 * (@medusajs/workflows-sdk create-hook.js throws on a second), and Mercur
 * registers none elsewhere: packages/core/src/workflows/cart/hooks consumes
 * setPricingContext, validate and beforeRefreshingPaymentCollection only.
 */

import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import {
  updateOrderTaxLinesWorkflow,
  updateTaxLinesWorkflow,
  upsertTaxLinesWorkflow,
} from "@medusajs/medusa/core-flows"

import {
  assertCartTaxGoverned,
  assertOrderTaxGoverned,
  cartTaxSubject,
  orderTaxSubject,
} from "../../lib/ubid-tax"
import type { SqlRunner } from "../../lib/ubid-tax"

const sqlRunner = (container: MedusaContainer): SqlRunner =>
  container.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)

/**
 * The CART subject is read structurally rather than through the workflow's DTO:
 * the two cart workflows fetch slightly different field sets, and the amounts
 * this needs (unit_price, quantity, shipping amount) are optional in one of
 * them.
 */
export const governCartTaxLines = async (
  { cart }: { cart: unknown },
  { container }: { container: MedusaContainer }
): Promise<void> => {
  await assertCartTaxGoverned(sqlRunner(container), cartTaxSubject(cart))
}

/**
 * The ORDER subject. Takes the whole hook payload — not just `order` — because
 * which lines upstream taxes depends on whether the payload carries `items` /
 * `shipping_methods` of its own, and because the `input.shipping_address`
 * override outranks the order's own address wherever it is readable.
 */
export const governOrderTaxLines = async (
  payload: { order: unknown },
  { container }: { container: MedusaContainer }
): Promise<void> => {
  await assertOrderTaxGoverned(sqlRunner(container), orderTaxSubject(payload))
}

updateTaxLinesWorkflow.hooks.setTaxLineContext(governCartTaxLines)
upsertTaxLinesWorkflow.hooks.setTaxLineContext(governCartTaxLines)
updateOrderTaxLinesWorkflow.hooks.setTaxLineContext(governOrderTaxLines)
