import { translate } from "../translate"

describe("provider event translation", () => {
  it("recognises a Xendit capture and takes uBid ids from metadata", () => {
    const e = translate("xendit", "payment.succeeded", {
      id: "cap_x1",
      amount: 10000,
      currency: "PHP",
      metadata: { ubid_order_group_id: "ordgrp_1", ubid_payment_id: "pay_1" },
    })
    expect(e.kind).toBe("CAPTURE_SUCCEEDED")
    expect(e.reference_id).toBe("cap_x1")
    expect(e.order_group_id).toBe("ordgrp_1")
    expect(e.currency_code).toBe("php")
  })

  it("recognises a PayMongo capture in its nested shape", () => {
    const e = translate("paymongo", "payment.paid", {
      data: { id: "pay_p1", attributes: { amount: 1000000, currency: "PHP" } },
    })
    expect(e.kind).toBe("CAPTURE_SUCCEEDED")
    expect(e.reference_id).toBe("pay_p1")
  })

  it("recognises refunds, chargebacks and payouts", () => {
    expect(translate("xendit", "refund.succeeded", { id: "r1" }).kind).toBe("REFUND_SUCCEEDED")
    expect(translate("xendit", "chargeback.created", { id: "c1" }).kind).toBe("CHARGEBACK")
    expect(translate("xendit", "payout.succeeded", { id: "p1" }).kind).toBe("PAYOUT_SUCCEEDED")
    expect(translate("xendit", "payout.failed", { id: "p2" }).kind).toBe("PAYOUT_FAILED")
  })

  it("IGNORES an event it does not recognise rather than guessing", () => {
    // An unrecognised event must never be coerced into looking like money.
    expect(translate("xendit", "customer.updated", { id: "x" }).kind).toBe("IGNORED")
    expect(translate("xendit", "some.future.event", { id: "x" }).kind).toBe("IGNORED")
  })

  it("IGNORES everything from an unknown provider", () => {
    expect(translate("mystery", "payment.succeeded", { id: "x" }).kind).toBe("IGNORED")
  })

  it("does not invent identity when metadata is absent", () => {
    const e = translate("xendit", "payment.succeeded", { id: "cap_x2", amount: 100 })
    expect(e.order_group_id).toBeUndefined()
    expect(e.seller_id).toBeUndefined()
  })
})
