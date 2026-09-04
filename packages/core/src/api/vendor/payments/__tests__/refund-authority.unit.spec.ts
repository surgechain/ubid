import { assertRefundWithinAuthority, type RefundAuthority } from "../refund-authority"

// Seller A owns order_a and is owed PHP 6,000 of a PHP 10,000 two-seller cart.
const authorityA: RefundAuthority = {
  order_id: "order_a",
  currency_code: "php",
  refundable_minor: 600000,
  refundable: 6000,
}

// Seller B is on the same shared payment but has nothing left on order_a.
const authorityBOnAsOrder: RefundAuthority = {
  order_id: "order_a",
  currency_code: "php",
  refundable_minor: 0,
  refundable: 0,
}

describe("vendor refund authority", () => {
  it("allows a refund within the seller's own economics", () => {
    expect(assertRefundWithinAuthority(authorityA, 6000)).toBe(600000)
    expect(assertRefundWithinAuthority(authorityA, 0.01)).toBe(1)
  })

  it("REFUSES a refund one centavo above the seller's own economics", () => {
    expect(() => assertRefundWithinAuthority(authorityA, 6000.01)).toThrow(
      /exceeds this seller's refundable amount of 6000/
    )
  })

  it("REFUSES a seller with no remaining economics on that order", () => {
    // This is the cross-seller case: B is on the shared payment, but B's
    // authority on A's order is zero, so every amount is refused.
    expect(() => assertRefundWithinAuthority(authorityBOnAsOrder, 1)).toThrow(
      /exceeds this seller's refundable amount of 0/
    )
    expect(() => assertRefundWithinAuthority(authorityBOnAsOrder, 10000)).toThrow(
      /exceeds this seller's refundable amount of 0/
    )
  })

  it("REFUSES an omitted amount instead of defaulting to the whole payment", () => {
    // The old behaviour: no amount meant refund everything on the shared
    // payment. A missing field must never be an instruction.
    expect(() => assertRefundWithinAuthority(authorityA, undefined)).toThrow(
      /must state an amount/
    )
  })

  it("REFUSES a non-positive amount", () => {
    expect(() => assertRefundWithinAuthority(authorityA, 0)).toThrow(/must be positive/)
    expect(() => assertRefundWithinAuthority(authorityA, -100)).toThrow(/must be positive/)
  })

  it("REFUSES sub-centavo precision rather than rounding it", () => {
    expect(() => assertRefundWithinAuthority(authorityA, 10.005)).toThrow(/more precision/)
  })

  it("compares in minor units, so float representation cannot leak value", () => {
    const tight: RefundAuthority = {
      order_id: "order_a", currency_code: "php",
      refundable_minor: 1999, refundable: 19.99,
    }
    expect(assertRefundWithinAuthority(tight, 19.99)).toBe(1999)
    expect(() => assertRefundWithinAuthority(tight, 20)).toThrow(/exceeds/)
  })
})
