/**
 * Reading a workflow hook's payload structurally, without trusting its DTO.
 *
 * Shared by ./cart.ts and ./order.ts because both hooks are handed a plain
 * object assembled by a `transform` in @medusajs/core-flows, with field sets
 * that differ between the three workflows and between the full-order and
 * partial-order branches of one of them. Every accessor here answers "null" or
 * "skip" rather than throwing: a payload shape this cannot parse must still
 * reach the policy checks, because those are what refuse.
 *
 * The one thing these helpers must never do is invent a country. An absent or
 * unreadable address yields `country_code: ""`, which `assertTaxGovernedForAddress`
 * treats as "no jurisdiction yet" and returns on — correct for a cart that has
 * not been addressed, and the exact reason the subject readers are split per
 * shape rather than shared: a reader pointed at the wrong key returns "" too,
 * and that is indistinguishable from an unaddressed cart. See ./order.ts.
 */

import { toMinor } from "../ubid-ledger/money"

export const readRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

export const readString = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null

export const readArray = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : []

export const readQuantity = (value: unknown): number => {
  const n = typeof value === "number" ? value : Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

/**
 * A line's taxable base in minor units, or null when it cannot be read.
 *
 * Null rather than a throw: representability is a secondary assertion and a
 * subject whose line shape this cannot parse must still be governed by the
 * policy checks above it. The amount is `unit_price × quantity`, which is what
 * upstream's calculateTaxTotal multiplies by the rate before promotions are
 * subtracted — an item carrying an adjustment is taxed on less than this, so
 * the survey is a lower bound on what the ledger will be handed, not a
 * complete account of it.
 */
export const taxableMinor = (
  amount: unknown,
  quantity: number,
  currencyCode: string
): number | null => {
  if (typeof amount !== "string" && typeof amount !== "number") {
    return null
  }
  const raw = String(amount).trim()
  if (!/^-?\d+(\.\d+)?$/.test(raw)) {
    return null
  }
  try {
    return toMinor(raw, currencyCode) * quantity
  } catch {
    return null
  }
}

/**
 * The taxable amounts of a `{ items, shipping_methods }` pair, in minor units.
 *
 * Identical for a cart and an order: upstream normalises both through
 * `normalizeLineItemsForTax` / `normalizeLineItemsForShipping`
 * (core-flows/dist/tax/steps/get-item-tax-lines.js:46-63), which read
 * `unit_price`/`quantity` from items and `amount` from shipping methods in
 * exactly this way.
 */
export const taxableAmountsMinor = (
  items: unknown[],
  shippingMethods: unknown[],
  currencyCode: string | null
): number[] => {
  const amounts: number[] = []
  if (!currencyCode) {
    return amounts
  }

  for (const item of items) {
    const line = readRecord(item)
    const quantity = readQuantity(line?.quantity)
    if (!line || quantity === 0) continue
    const minor = taxableMinor(line.unit_price, quantity, currencyCode)
    if (minor !== null) amounts.push(minor)
  }
  for (const method of shippingMethods) {
    const shipping = readRecord(method)
    if (!shipping) continue
    const minor = taxableMinor(shipping.amount, 1, currencyCode)
    if (minor !== null) amounts.push(minor)
  }

  return amounts
}

/** The two address fields tax resolution reads, from a `shipping_address`. */
export const readAddress = (
  value: unknown
): { country_code: string; province_code: string | null } => {
  const address = readRecord(value)
  return {
    country_code: readString(address?.country_code) ?? "",
    province_code: readString(address?.province),
  }
}
