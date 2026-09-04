import { AllocationError, allocate } from "../allocation"

// The ADR-008 acceptance scenario: buyer pays PHP 10,000, seller A sold 6,000,
// seller B sold 4,000, with a non-zero test commission.
const tenThousand = () => ({
  order_group_id: "ordgrp_1",
  payment_id: "pay_1",
  currency_code: "php",
  payment_amount: "10000",
  orders: [
    {
      id: "order_a", currency_code: "php", seller_id: "sel_a",
      items: [{ id: "item_a", subtotal: "6000" }],
      shipping_methods: [],
    },
    {
      id: "order_b", currency_code: "php", seller_id: "sel_b",
      items: [{ id: "item_b", subtotal: "4000" }],
      shipping_methods: [],
    },
  ],
  commission_lines: [
    { item_id: "item_a", amount: "600" },
    { item_id: "item_b", amount: "400" },
  ],
})

describe("ubid-ledger allocation", () => {
  it("attributes each seller their own economics, not a proportional share", () => {
    const result = allocate(tenThousand())
    expect(result.payment_minor).toBe(1000000)

    const a = result.sellers.find((s) => s.seller_id === "sel_a")!
    const b = result.sellers.find((s) => s.seller_id === "sel_b")!
    expect(a.gross_minor).toBe(600000)
    expect(b.gross_minor).toBe(400000)
    expect(a.commission_minor).toBe(60000)
    expect(b.commission_minor).toBe(40000)
  })

  it("reconciles exactly, with no unexplained remainder", () => {
    const result = allocate(tenThousand())
    const attributed = result.sellers.reduce((n, s) => n + s.gross_minor + s.shipping_minor, 0)
    expect(attributed).toBe(result.payment_minor)
  })

  it("attributes shipping to the seller that owns the shipping method", () => {
    const input = tenThousand()
    input.payment_amount = "10250"
    input.orders[0].shipping_methods = [{ id: "sm_a", subtotal: "150" }]
    input.orders[1].shipping_methods = [{ id: "sm_b", subtotal: "100" }]

    const result = allocate(input)
    expect(result.sellers.find((s) => s.seller_id === "sel_a")!.shipping_minor).toBe(15000)
    expect(result.sellers.find((s) => s.seller_id === "sel_b")!.shipping_minor).toBe(10000)
  })

  it("carries a negotiated Deal Check price straight through as seller gross", () => {
    const input = tenThousand()
    // Buyer negotiated A's item down from 6,000 to 5,000.
    input.orders[0].items = [{ id: "item_a", subtotal: "5000" }]
    input.commission_lines = [
      { item_id: "item_a", amount: "500" },
      { item_id: "item_b", amount: "400" },
    ]
    input.payment_amount = "9000"

    const result = allocate(input)
    expect(result.sellers.find((s) => s.seller_id === "sel_a")!.gross_minor).toBe(500000)
    expect(result.sellers.find((s) => s.seller_id === "sel_b")!.gross_minor).toBe(400000)
  })

  it("REFUSES to write an unbalanced ledger when the shares miss the payment", () => {
    const input = tenThousand()
    input.payment_amount = "10001"
    expect(() => allocate(input)).toThrow(AllocationError)
    // The remainder must be named, not swallowed.
    expect(() => allocate(input)).toThrow(/remainder 100/)
  })

  it("refuses two orders for the same seller in one payment", () => {
    const input = tenThousand()
    input.orders[1].seller_id = "sel_a"
    expect(() => allocate(input)).toThrow(AllocationError)
  })

  it("refuses commission larger than the seller's own economics", () => {
    const input = tenThousand()
    input.commission_lines = [{ item_id: "item_a", amount: "7000" }, { item_id: "item_b", amount: "400" }]
    expect(() => allocate(input)).toThrow(/exceeds seller economics/)
  })
})
