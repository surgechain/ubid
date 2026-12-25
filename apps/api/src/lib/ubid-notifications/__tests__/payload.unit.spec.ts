/**
 * The payload shape is the half of F-39 that a provider configuration cannot
 * fix. Medusa's own subscriber resolves `order.email` off a single object; this
 * build emits an array of `{ id }`.
 */

import { orderIdsFromEvent } from "../payload"

describe("orderIdsFromEvent", () => {
  it("reads every order in the array a split checkout emits", () => {
    expect(orderIdsFromEvent([{ id: "order_1" }, { id: "order_2" }, { id: "order_3" }])).toEqual([
      "order_1",
      "order_2",
      "order_3",
    ])
  })

  it("deduplicates a redelivered array", () => {
    expect(orderIdsFromEvent([{ id: "order_1" }, { id: "order_1" }])).toEqual(["order_1"])
  })

  it("still reads a single-object payload", () => {
    expect(orderIdsFromEvent({ id: "order_1" })).toEqual(["order_1"])
  })

  it("reads an order_ids list", () => {
    expect(orderIdsFromEvent({ order_ids: ["order_1", "order_2"] })).toEqual([
      "order_1",
      "order_2",
    ])
  })

  it("yields nothing for a payload it cannot address", () => {
    for (const payload of [null, undefined, {}, [], [{}], [{ id: 1 }], "", 7, { id: "" }]) {
      expect(orderIdsFromEvent(payload)).toEqual([])
    }
  })
})
