/**
 * The one place that knows what an `order.placed` payload actually looks like
 * in this build.
 *
 * 🔑 CORRECTED 2026-12-25. This comment previously said the split checkout
 * emits ONE `order.placed` carrying an ARRAY, and that is wrong at the
 * subscriber. The workflow does hand `emitEventStep` an array
 * (`complete-cart-with-split-orders.ts` L564-566,
 * `createdOrders.map((order) => ({ id: order.id }))`), but the step FANS IT
 * OUT before it reaches the bus: `@medusajs/core-flows` 2.18.0
 * `common/steps/emit-event.js` L53-63 does
 * `dataArray.map(dt => ({ name, data: dt }))` and emits that list, so a
 * two-seller cart produces TWO `order.placed` messages each carrying a single
 * `{ id }`. Proven by a journey test that replays the observed deliveries and
 * by two "Processing order.placed which has 1 subscribers" log lines.
 *
 * This function still accepts both shapes deliberately — the array form is
 * what the workflow passes, and nothing guarantees the step keeps fanning out.
 *
 * The part that was and remains true: Medusa's own order-confirmation
 * subscriber keys `order.created`, which is emitted NOWHERE in this monorepo,
 * so it cannot fire here regardless of payload shape. Anything reading the
 * payload reads it through this function.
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
