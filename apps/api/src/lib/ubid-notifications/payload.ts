/**
 * The one place that knows what an `order.placed` payload actually looks like
 * in this build.
 *
 * 🔑 Mercur's split checkout emits ONE `order.placed` carrying an ARRAY of the
 * orders the cart was split into
 * (`packages/core/src/workflows/cart/workflows/complete-cart-with-split-orders.ts`
 * L564-566: `createdOrders.map((order) => ({ id: order.id }))`, emitted at
 * L574-579). Medusa's own order-confirmation subscriber keys `order.created`
 * and resolves `order.email` from a single object, so it cannot fire here on
 * either count. Anything reading the payload reads it through this function.
 */

const idOf = (entry: unknown): string | undefined => {
  if (typeof entry === "string") {
    return entry.length ? entry : undefined
  }
  if (entry !== null && typeof entry === "object") {
    const { id } = entry as { id?: unknown }
    if (typeof id === "string" && id.length) {
      return id
    }
  }
  return undefined
}

/** Order ids carried by an `order.placed` event, in emission order, deduplicated. */
export const orderIdsFromEvent = (data: unknown): string[] => {
  const ids: string[] = []
  const push = (id: string | undefined) => {
    if (id && !ids.includes(id)) {
      ids.push(id)
    }
  }

  if (Array.isArray(data)) {
    data.forEach((entry) => push(idOf(entry)))
    return ids
  }

  if (data !== null && typeof data === "object") {
    const shape = data as { order_ids?: unknown; orders?: unknown }
    push(idOf(data))
    if (Array.isArray(shape.order_ids)) {
      shape.order_ids.forEach((entry) => push(idOf(entry)))
    }
    if (Array.isArray(shape.orders)) {
      shape.orders.forEach((entry) => push(idOf(entry)))
    }
  }

  return ids
}
