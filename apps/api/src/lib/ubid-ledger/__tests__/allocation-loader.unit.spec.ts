import { AllocationLoadError, createAllocationLoader, type QueryGraph } from "../allocation-loader"
import { AllocationError, allocate } from "../allocation"

/**
 * A fake query graph shaped like Medusa's, so the loader is exercised for real
 * without booting the container. Each entity answers from a fixture.
 */
const makeQuery = (fixture: {
  cartId?: string | null
  orderIds?: string[]
  orders?: Array<Record<string, unknown>>
  commissionLines?: Array<Record<string, unknown>>
}): QueryGraph => ({
  graph: async ({ entity }) => {
    switch (entity) {
      case "payment":
        return {
          data: fixture.cartId
            ? [{ id: "pay_1", payment_collection: { cart: { id: fixture.cartId } } }]
            : [{ id: "pay_1", payment_collection: null }],
        }
      case "order_cart":
        return { data: (fixture.orderIds ?? []).map((id) => ({ order_id: id })) }
      case "order":
        return { data: fixture.orders ?? [] }
      case "commission_line":
        return { data: fixture.commissionLines ?? [] }
      default:
        return { data: [] }
    }
  },
})

const TWO_SELLERS = {
  cartId: "cart_1",
  orderIds: ["order_a", "order_b"],
  orders: [
    {
      id: "order_a", currency_code: "php", seller: { id: "sel_a" },
      items: [{ id: "item_a", subtotal: "6000", tax_total: "0" }],
      shipping_methods: [],
    },
    {
      id: "order_b", currency_code: "php", seller: { id: "sel_b" },
      items: [{ id: "item_b", subtotal: "4000", tax_total: "0" }],
      shipping_methods: [],
    },
  ],
  commissionLines: [
    { item_id: "item_a", amount: "600" },
    { item_id: "item_b", amount: "400" },
  ],
}

const captureEvent = (over: Record<string, unknown> = {}) => ({
  reference_id: "cap_1",
  payment_id: "pay_1",
  order_group_id: "ordgrp_1",
  currency_code: "php",
  amount: "10000",
  ...over,
})

describe("the production allocation loader", () => {
  it("derives a single seller's economics from the order", async () => {
    const load = createAllocationLoader(
      makeQuery({
        cartId: "cart_1",
        orderIds: ["order_a"],
        orders: [
          {
            id: "order_a", currency_code: "php", seller: { id: "sel_a" },
            items: [{ id: "item_a", subtotal: "6000", tax_total: "0" }],
            shipping_methods: [],
          },
        ],
        commissionLines: [{ item_id: "item_a", amount: "600" }],
      })
    )
    const input = await load(captureEvent({ amount: "6000" }))
    const result = allocate(input!)
    expect(result.sellers).toHaveLength(1)
    expect(result.sellers[0]).toMatchObject({
      seller_id: "sel_a", gross_minor: 600000, commission_minor: 60000,
    })
  })

  it("derives a multi-seller cart, each seller from their own order", async () => {
    const load = createAllocationLoader(makeQuery(TWO_SELLERS))
    const result = allocate((await load(captureEvent()))!)

    expect(result.payment_minor).toBe(1000000)
    expect(result.sellers.find((s) => s.seller_id === "sel_a")!.gross_minor).toBe(600000)
    expect(result.sellers.find((s) => s.seller_id === "sel_b")!.gross_minor).toBe(400000)
  })

  it("carries a negotiated Deal Check price with no special handling", async () => {
    // The negotiated price IS the item subtotal by the time an order exists,
    // so the loader needs no knowledge of bargaining at all.
    const negotiated = JSON.parse(JSON.stringify(TWO_SELLERS))
    negotiated.orders[0].items[0].subtotal = "5000"
    negotiated.commissionLines[0].amount = "500"

    const load = createAllocationLoader(makeQuery(negotiated))
    const result = allocate((await load(captureEvent({ amount: "9000" })))!)
    expect(result.sellers.find((s) => s.seller_id === "sel_a")!.gross_minor).toBe(500000)
  })

  it("attributes shipping to the seller whose order carries it", async () => {
    const shipped = JSON.parse(JSON.stringify(TWO_SELLERS))
    shipped.orders[0].shipping_methods = [{ id: "sm_a", subtotal: "150", tax_total: "0" }]
    shipped.orders[1].shipping_methods = [{ id: "sm_b", subtotal: "100", tax_total: "0" }]

    const load = createAllocationLoader(makeQuery(shipped))
    const result = allocate((await load(captureEvent({ amount: "10250" })))!)
    expect(result.sellers.find((s) => s.seller_id === "sel_a")!.shipping_minor).toBe(15000)
    expect(result.sellers.find((s) => s.seller_id === "sel_b")!.shipping_minor).toBe(10000)
  })

  it("includes tax in the seller's gross", async () => {
    const taxed = JSON.parse(JSON.stringify(TWO_SELLERS))
    taxed.orders[0].items[0].tax_total = "720"
    const load = createAllocationLoader(makeQuery(taxed))
    const result = allocate((await load(captureEvent({ amount: "10720" })))!)
    expect(result.sellers.find((s) => s.seller_id === "sel_a")!.gross_minor).toBe(672000)
  })

  describe("failing closed", () => {
    it("FAILS CLOSED when the captured amount does not reconcile", async () => {
      const load = createAllocationLoader(makeQuery(TWO_SELLERS))
      const input = await load(captureEvent({ amount: "10001" }))
      // The loader reads; `allocate` is what refuses. It names the remainder
      // rather than silently absorbing it.
      expect(() => allocate(input!)).toThrow(AllocationError)
      expect(() => allocate(input!)).toThrow(/remainder 100/)
    })

    it("FAILS CLOSED on a one-centavo shortfall", async () => {
      const load = createAllocationLoader(makeQuery(TWO_SELLERS))
      const input = await load(captureEvent({ amount: "9999.99" }))
      expect(() => allocate(input!)).toThrow(/remainder -1/)
    })

    it("FAILS CLOSED when the provider currency differs from the order", async () => {
      const load = createAllocationLoader(makeQuery(TWO_SELLERS))
      const input = await load(captureEvent({ currency_code: "usd" }))
      expect(() => allocate(input!)).toThrow(/but the payment is in usd/)
    })

    it("REFUSES an order with no seller rather than guessing one", async () => {
      const orphan = JSON.parse(JSON.stringify(TWO_SELLERS))
      orphan.orders[1].seller = null
      const load = createAllocationLoader(makeQuery(orphan))
      await expect(load(captureEvent())).rejects.toThrow(AllocationLoadError)
      await expect(load(captureEvent())).rejects.toThrow(/has no seller/)
    })

    it("REFUSES a capture that carries no uBid payment id", async () => {
      const load = createAllocationLoader(makeQuery(TWO_SELLERS))
      await expect(load(captureEvent({ payment_id: null }))).rejects.toThrow(AllocationLoadError)
      await expect(load(captureEvent({ payment_id: null }))).rejects.toThrow(
        /carries no uBid payment id/
      )
    })

    it("REFUSES a capture that states no amount", async () => {
      const load = createAllocationLoader(makeQuery(TWO_SELLERS))
      await expect(load(captureEvent({ amount: undefined }))).rejects.toThrow(AllocationLoadError)
      await expect(load(captureEvent({ amount: undefined }))).rejects.toThrow(
        /states no amount/
      )
    })
  })

  describe("retryable, not fatal", () => {
    it("returns null when the payment has no cart yet", async () => {
      const load = createAllocationLoader(makeQuery({ cartId: null }))
      expect(await load(captureEvent())).toBeNull()
    })

    it("returns null when the cart has no orders yet", async () => {
      const load = createAllocationLoader(makeQuery({ cartId: "cart_1", orderIds: [] }))
      expect(await load(captureEvent())).toBeNull()
    })

    it("returns null when only some orders are visible — never a partial split", async () => {
      // Allocating from half the orders would reconcile against half the money
      // and credit one seller for the whole capture.
      const partial = JSON.parse(JSON.stringify(TWO_SELLERS))
      partial.orders = [partial.orders[0]]
      const load = createAllocationLoader(makeQuery(partial))
      expect(await load(captureEvent())).toBeNull()
    })
  })
})
