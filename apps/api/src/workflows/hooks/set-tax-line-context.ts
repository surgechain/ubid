/**
 * The cart tax hook. This is the only place uBid's VAT rulings reach a buyer.
 *
 * `setTaxLineContext` is exposed by both workflows that write cart tax lines —
 * updateTaxLinesWorkflow (the force-refresh path and the Calculate Taxes store
 * route) and upsertTaxLinesWorkflow (the incremental path taken when an item or
 * a shipping method changes). In both it is a real step, registered after the
 * cart has been fetched with its shipping address and before
 * getItemTaxLinesStep resolves @medusajs/tax's getTaxLines, so a throw here
 * fails the workflow and no tax line is written at all.
 *
 * That ordering is the whole point. Upstream has two silent-zero paths — no
 * parent tax region returns [], and a region with no rate returns [] — and both
 * render as "₱0.00 VAT" on an invoice, indistinguishable from a ruled
 * zero-rated sale. Refusing before getTaxLines is reached turns both of them
 * into a loud failure for any jurisdiction uBid governs, and leaves every
 * ungoverned jurisdiction exactly as it was.
 *
 * Only one handler may be registered per hook per workflow, and Mercur
 * registers none elsewhere (packages/core/src/workflows/cart/hooks consumes
 * setPricingContext, validate and beforeRefreshingPaymentCollection).
 */

import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import {
  updateTaxLinesWorkflow,
  upsertTaxLinesWorkflow,
} from "@medusajs/medusa/core-flows"

import {
  assertCartTaxGoverned,
  cartTaxSubject,
} from "../../lib/ubid-tax"
import type { SqlRunner } from "../../lib/ubid-tax"

/**
 * The cart is read structurally rather than through the workflow's DTO: the
 * two workflows fetch slightly different field sets, and the amounts this
 * needs (unit_price, quantity, shipping amount) are optional in one of them.
 */
const governTaxLines = async (
  { cart }: { cart: unknown },
  { container }: { container: MedusaContainer }
): Promise<void> => {
  const knex = container.resolve<SqlRunner>(
    ContainerRegistrationKeys.PG_CONNECTION
  )
  await assertCartTaxGoverned(knex, cartTaxSubject(cart))
}

updateTaxLinesWorkflow.hooks.setTaxLineContext(governTaxLines)
upsertTaxLinesWorkflow.hooks.setTaxLineContext(governTaxLines)
