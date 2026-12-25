/**
 * The event key, asserted against the emission site rather than against memory.
 *
 * This is the assertion F-39 needed and nobody had: a subscriber keyed to an
 * event this build never emits is indistinguishable, at runtime, from no
 * subscriber at all — and from a correctly keyed one that simply had no orders
 * yet. `price-proposal-consume.ts` L36 carries exactly that mistake today.
 */

import fs from "fs"
import path from "path"
import { OrderWorkflowEvents } from "@medusajs/framework/utils"
import type { MedusaContainer, Subscriber } from "@medusajs/framework/types"

import orderConfirmationNotify, { config } from "../order-confirmation-notify"

const REPO = path.resolve(__dirname, "../../../../..")
const SPLIT_CHECKOUT = path.join(
  REPO,
  "packages/core/src/workflows/cart/workflows/complete-cart-with-split-orders.ts"
)
const GROUP_EVENTS = path.join(REPO, "packages/core/src/workflows/events.ts")

const source = (file: string) => fs.readFileSync(file, "utf8")

describe("order-confirmation-notify subscription", () => {
  it("is keyed to the event the split checkout actually emits", () => {
    expect(source(SPLIT_CHECKOUT)).toContain("eventName: OrderWorkflowEvents.PLACED")
    expect(OrderWorkflowEvents.PLACED).toBe("order.placed")
    expect(config.event).toBe(OrderWorkflowEvents.PLACED)
  })

  it("is not keyed to order.created, which this build emits nowhere", () => {
    const keys = Array.isArray(config.event) ? config.event : [config.event]
    expect(keys).not.toContain("order.created")
  })

  it("does not repeat the dead order-group key", () => {
    // The emitted name is `order_group.created`; the key already in production
    // is `order-group.placed`. Neither spelling belongs here.
    expect(source(GROUP_EVENTS)).toContain('CREATED: "order_group.created"')
    const keys = Array.isArray(config.event) ? config.event : [config.event]
    expect(keys).not.toContain("order-group.placed")
    expect(keys).not.toContain("order_group.created")
  })
})

describe("order-confirmation-notify handler", () => {
  it("resolves nothing when the payload carries no order", async () => {
    const resolve = jest.fn()
    const container = { resolve } as unknown as MedusaContainer

    await orderConfirmationNotify({
      event: { name: "order.placed", data: [{}] },
      container,
    } as unknown as Parameters<Subscriber<unknown>>[0])

    expect(resolve).not.toHaveBeenCalled()
  })
})
