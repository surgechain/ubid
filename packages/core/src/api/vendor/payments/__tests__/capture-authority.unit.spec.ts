import fs from "fs"
import path from "path"

import { assertSellerMayNotCapture } from "../capture-authority"

const CAPTURE_ROUTE = path.join(__dirname, "../[id]/capture/route.ts")
const REFUND_ROUTE = path.join(__dirname, "../[id]/refund/route.ts")

describe("F-25 · a seller may not capture a shared marketplace payment", () => {
  it("REFUSES seller A", () => {
    expect(() => assertSellerMayNotCapture("sel_a", "pay_shared")).toThrow(
      /Seller sel_a may not capture payment pay_shared/
    )
  })

  it("REFUSES seller B on the very same payment", () => {
    expect(() => assertSellerMayNotCapture("sel_b", "pay_shared")).toThrow(
      /Seller sel_b may not capture payment pay_shared/
    )
  })

  it("explains that capture is platform authority, not a missing endpoint", () => {
    expect(() => assertSellerMayNotCapture("sel_a", "pay_shared")).toThrow(
      /platform authority/
    )
  })

  it("owning a child order grants no authority over the shared payment", () => {
    // The refusal takes no order argument at all: there is no input a seller
    // could supply -- order ownership included -- that would grant capture.
    expect(assertSellerMayNotCapture.length).toBe(2)
    expect(() => assertSellerMayNotCapture("sel_owner_of_order_a", "pay_shared")).toThrow()
  })

  it("a caller-supplied amount cannot create capture authority", () => {
    // The route no longer reads an amount, so there is nothing to supply.
    const route = fs.readFileSync(CAPTURE_ROUTE, "utf8")
    expect(route).not.toMatch(/validatedBody/)
    expect(route).not.toMatch(/amount/)
  })

  it("an omitted amount cannot trigger a full capture", () => {
    // The old hole was `amount` optional, defaulting to the whole payment.
    // The route cannot capture at all now, with or without an amount.
    const route = fs.readFileSync(CAPTURE_ROUTE, "utf8")
    expect(route).not.toMatch(/capturePaymentWorkflow/)
  })

  it("platform capture remains possible through the platform workflow", () => {
    const platform = fs.readFileSync(
      path.join(__dirname, "../../../../workflows/payment/workflows/process-payment.ts"),
      "utf8"
    )
    expect(platform).toMatch(/capturePaymentWorkflow/)
  })

  it("the refund route still works — this ruling narrows capture, not refunds", () => {
    const refund = fs.readFileSync(REFUND_ROUTE, "utf8")
    expect(refund).toMatch(/refundPaymentWorkflow/)
    expect(refund).toMatch(/resolveSellerRefundAuthority/)
  })
})
