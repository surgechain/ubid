/**
 * The third writer of tax lines, and the reader it needs.
 *
 * `updateOrderTaxLinesWorkflow` (@medusajs/core-flows 2.18.0,
 * dist/order/workflows/update-tax-lines.js) calls the *same*
 * `getItemTaxLinesStep` as the two cart workflows and writes through
 * `setOrderTaxLinesForItemsStep`. It exposes its own `setTaxLineContext` hook,
 * and until this file existed nothing registered on it — so "tax lines cannot
 * be written without a ruling" was true of carts and false of orders.
 *
 * Its callers are not obscure. In 2.18.0: createOrderWorkflow (admin and draft
 * orders), addDraftOrderItemsWorkflow, add/updateDraftOrderShippingMethods,
 * orderEditAddNewItemWorkflow, createOrderEditShippingMethodWorkflow,
 * exchangeAddNewItemWorkflow, createExchangeShippingMethodWorkflow,
 * claimAddNewItemWorkflow, createClaimShippingMethodWorkflow and
 * createReturnShippingMethodWorkflow. Mercur exposes those at
 * packages/core/src/api/vendor/order-edits/[id]/items, .../shipping-method,
 * vendor/claims/.../shipping-method, vendor/exchanges/.../shipping-method,
 * vendor/returns/[id]/shipping-method and admin/order-edits/[id]/items. The
 * concrete failure: a seller adds an item to a PH order, `getTaxLines` for a
 * jurisdiction with no ruled rate returns `[]`, an `order_line_item` is written
 * with no tax line, and the edit is confirmed and invoiced at ₱0.00 VAT — the
 * silent zero, arriving through the one door nobody was watching.
 *
 * ── Why this file is not three lines reusing the cart handler ──────────────
 *
 * Because the cart handler destructures `{ cart }`, and the order hook's
 * payload is `{ order, items, shipping_methods }`. Registering the cart handler
 * on the order workflow would hand `cartTaxSubject` an `undefined`, which it
 * reads — by design, for carts that are not addressed yet — as
 * `country_code: ""`, and `assertTaxGovernedForAddress` returns on an empty
 * country. The guard would be *registered*, would *run*, would raise nothing,
 * and would pass every test that only checks registration. Fail-open by
 * construction, and indistinguishable from working. So the reader is written
 * against the order payload, and the test beside it asserts that the registered
 * order handler refuses a PH order — not merely that something is registered.
 *
 * ── What upstream actually taxes ──────────────────────────────────────────
 *
 * Mirrored from the workflow's own transform (update-tax-lines.js:199-216) so
 * that what is governed is what is charged:
 *
 *   * `shipping_address` — `getItemTaxLinesStep` resolves the address as
 *     `input.shipping_address ?? order.shipping_address`
 *     (get-item-tax-lines.js:7). The override is what returns and exchanges use
 *     to tax against a different destination, so when it is readable on the
 *     payload it is the address governed, exactly as upstream would. In 2.18.0
 *     the hook payload does not carry it and the order's own address is what is
 *     read; the precedence is written out anyway because the day it starts
 *     arriving is not a day anyone will re-derive this.
 *   * the taxed lines — a call naming `item_ids`/`shipping_method_ids` taxes
 *     those (the `items` / `shipping_methods` keys of the payload); a call
 *     naming neither taxes `order.items` and `order.shipping_methods`. Reading
 *     the wrong one would survey amounts upstream is not taxing.
 */

import { assertTaxGovernedForAddress } from "./cart"
import {
  readAddress,
  readArray,
  readRecord,
  readString,
  taxableAmountsMinor,
} from "./read"
import type { SqlRunner, TaxAddress } from "./types"

/** What the order hook can see, read structurally from the hook payload. */
export interface OrderTaxSubject {
  order_id: string | null
  currency_code: string | null
  address: TaxAddress
  /** True when the address came from the `input.shipping_address` override. */
  address_is_override: boolean
  taxable_amounts_minor: number[]
}

/**
 * Read an ORDER hook payload: `{ order, items, shipping_methods }`, plus the
 * `shipping_address` override where a future core-flows exposes it.
 *
 * `payload.order`, not `payload.cart`. If you are reading this because a guard
 * stopped refusing, that is the line to check.
 */
export const orderTaxSubject = (payload: unknown): OrderTaxSubject => {
  const hook = readRecord(payload)
  const order = readRecord(hook?.order)
  const currencyCode = readString(order?.currency_code)

  // The override, honoured with upstream's own precedence. `?? order.shipping_address`
  // is get-item-tax-lines.js:7; `hook.input?.shipping_address` covers the shape
  // where a payload forwards the workflow input rather than the field.
  const overrideCandidate =
    readRecord(hook?.shipping_address) ??
    readRecord(readRecord(hook?.input)?.shipping_address)
  const override = overrideCandidate
    ? readAddress(overrideCandidate)
    : null
  const addressIsOverride = override !== null && override.country_code !== ""

  // A partial call taxes the ids it was given; a full-order call taxes the
  // order. `when(...).then(...)` leaves these undefined on the branch not
  // taken, which is how the two are told apart — mirroring `isFullOrder`
  // at update-tax-lines.js:152.
  const partial =
    Array.isArray(hook?.items) || Array.isArray(hook?.shipping_methods)
  const items = partial ? readArray(hook?.items) : readArray(order?.items)
  const shippingMethods = partial
    ? readArray(hook?.shipping_methods)
    : readArray(order?.shipping_methods)

  return {
    order_id: readString(order?.id),
    currency_code: currencyCode,
    address: addressIsOverride
      ? (override as TaxAddress)
      : readAddress(order?.shipping_address),
    address_is_override: addressIsOverride,
    taxable_amounts_minor: taxableAmountsMinor(
      items,
      shippingMethods,
      currencyCode
    ),
  }
}

/**
 * Refuse to let order tax lines be computed for a governed jurisdiction whose
 * VAT nobody has ruled. Same policy checks as the cart path, same refusals,
 * same HTTP 400 — only the subject differs, and it says "order" so an operator
 * reading the refusal knows a seller's order edit was blocked rather than a
 * storefront checkout.
 */
export const assertOrderTaxGoverned = async (
  knex: SqlRunner,
  subject: OrderTaxSubject
): Promise<void> =>
  assertTaxGovernedForAddress(
    knex,
    subject.address,
    subject.taxable_amounts_minor,
    "order"
  )
