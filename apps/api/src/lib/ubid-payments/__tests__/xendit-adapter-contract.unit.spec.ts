/**
 * XENDIT ADAPTER CONTRACT TESTS — **NOT SANDBOX TESTS**.
 *
 * Nothing here has ever spoken to Xendit. These exercise uBid's side of the
 * boundary only: configuration, fail-closed behaviour, request shaping, and the
 * pure translation of a status payload.
 *
 * Passing this file is NOT evidence that the Xendit integration works. Anything
 * depending on a real provider response deliberately throws AdapterNotConnected
 * rather than returning an invented success, so this suite cannot be mistaken
 * for a working integration.
 */

import {
  AdapterNotConfigured,
  AdapterNotConnected,
  OPTIONAL_CONFIG,
  REQUIRED_CONFIG,
  XenditAdapter,
  configFromEnv,
} from "../providers/xendit"

const configured = () =>
  new XenditAdapter({ secretKey: "xnd_test_key", callbackToken: "cb_token" })

describe("Xendit adapter — configuration fails closed", () => {
  it("REFUSES to operate with no configuration at all", () => {
    expect(() => new XenditAdapter({}).assertConfigured()).toThrow(AdapterNotConfigured)
  })

  it("REFUSES with a secret key but no callback token", () => {
    expect(() =>
      new XenditAdapter({ secretKey: "xnd_test_key" }).assertConfigured()
    ).toThrow(/XENDIT_CALLBACK_TOKEN missing/)
  })

  it("REFUSES with a callback token but no secret key", () => {
    expect(() =>
      new XenditAdapter({ callbackToken: "cb" }).assertConfigured()
    ).toThrow(/XENDIT_SECRET_KEY missing/)
  })

  it("accepts a complete configuration", () => {
    expect(() => configured().assertConfigured()).not.toThrow()
  })

  it("reads configuration from the environment and defaults the base URL", () => {
    const c = configFromEnv({ XENDIT_SECRET_KEY: "k", XENDIT_CALLBACK_TOKEN: "t" })
    expect(c.baseUrl).toBe("https://api.xendit.co")
    expect(c.splitRuleId).toBeNull()
  })

  it("names exactly the secrets a sandbox pass will need", () => {
    expect([...REQUIRED_CONFIG]).toEqual(["XENDIT_SECRET_KEY", "XENDIT_CALLBACK_TOKEN"])
    expect([...OPTIONAL_CONFIG]).toContain("XENDIT_SPLIT_RULE_ID")
  })
})

describe("Xendit adapter — network operations are NOT stubbed", () => {
  const ops: Array<[string, () => Promise<unknown>]> = [
    ["createSubAccount", () => configured().createSubAccount({
      seller_id: "sel_a", email: "a@example.com",
      business_name: "A", account_type: "managed",
    })],
    ["getAccountStatus", () => configured().getAccountStatus("xen_1")],
    ["createPayment", () => configured().createPayment({
      metadata: { ubid_payment_id: "pay_1" }, amount_minor: 1000, currency_code: "php",
    })],
    ["refund", () => configured().refund({
      provider_payment_id: "p", amount_minor: 1, currency_code: "php", idempotency_key: "k",
    })],
    ["payout", () => configured().payout({
      provider_account_id: "a", amount_minor: 1, currency_code: "php", idempotency_key: "k",
    })],
  ]

  it.each(ops)("%s throws AdapterNotConnected rather than a fake success", async (_n, call) => {
    // A stub returning a plausible success would let this lane look finished
    // and move every wrong field name to production.
    await expect(call()).rejects.toThrow(AdapterNotConnected)
  })

  it("an UNCONFIGURED adapter fails on configuration before it fails on connection", async () => {
    await expect(new XenditAdapter({}).getAccountStatus("x")).rejects.toThrow(AdapterNotConfigured)
  })
})

describe("Xendit adapter — request shaping (uBid's side, fully testable)", () => {
  it("carries the uBid seller id into sub-account metadata", () => {
    const body = configured().buildSubAccountRequest({
      seller_id: "sel_a", email: "a@example.com",
      business_name: "Kickz Corner", account_type: "managed",
    })
    expect(body).toMatchObject({
      email: "a@example.com",
      type: "MANAGED",
      metadata: { ubid_seller_id: "sel_a" },
    })
  })

  it("routes a charge to a sub-account with for-user-id", () => {
    const headers = configured().buildChargeHeaders({
      metadata: { ubid_payment_id: "pay_1" },
      amount_minor: 1000, currency_code: "php",
      for_account_id: "xen_acc_1",
    })
    expect(headers["for-user-id"]).toBe("xen_acc_1")
  })

  it("omits for-user-id entirely when there is no sub-account", () => {
    const headers = configured().buildChargeHeaders({
      metadata: { ubid_payment_id: "pay_1" }, amount_minor: 1000, currency_code: "php",
    })
    expect(headers["for-user-id"]).toBeUndefined()
  })

  it("applies the platform split rule when one is configured", () => {
    const adapter = new XenditAdapter({
      secretKey: "k", callbackToken: "t", splitRuleId: "splitrule_1",
    })
    const headers = adapter.buildChargeHeaders({
      metadata: { ubid_payment_id: "pay_1" }, amount_minor: 1000, currency_code: "php",
    })
    expect(headers["with-split-rule"]).toBe("splitrule_1")
  })
})

describe("Xendit adapter — status translation defaults to the RESTRICTIVE reading", () => {
  const t = (payload: Record<string, unknown>) => configured().translateAccountStatus(payload)

  it("translates a live account to completed and verified", () => {
    const s = t({ id: "xen_1", status: "LIVE" })
    expect(s).toMatchObject({
      provider_account_id: "xen_1",
      onboarding_state: "COMPLETED", kyc_state: "VERIFIED",
      payments_enabled: true, payouts_enabled: true,
    })
  })

  it("an UNKNOWN status never reads as verified", () => {
    // The failure that matters: a status nobody anticipated must not grant
    // capabilities. Absence of information is not permission.
    const s = t({ id: "xen_1", status: "SOME_NEW_STATUS_XENDIT_ADDED" })
    expect(s.kyc_state).toBe("UNVERIFIED")
    expect(s.payments_enabled).toBe(false)
    expect(s.payouts_enabled).toBe(false)
  })

  it("a MISSING status never reads as verified", () => {
    const s = t({ id: "xen_1" })
    expect(s.kyc_state).toBe("UNVERIFIED")
    expect(s.payouts_enabled).toBe(false)
  })

  it("outstanding requirements block payouts even when otherwise verified", () => {
    const s = t({ id: "xen_1", status: "LIVE", requirements: ["government_id"] })
    expect(s.kyc_state).toBe("VERIFIED")
    expect(s.payouts_enabled).toBe(false)
    expect(s.requirements).toEqual(["government_id"])
  })

  it("a suspended account is RESTRICTED with its reason preserved", () => {
    const s = t({ id: "xen_1", status: "SUSPENDED", suspension_reason: "docs expired" })
    expect(s.kyc_state).toBe("RESTRICTED")
    expect(s.payouts_enabled).toBe(false)
    expect(s.restriction_reason).toBe("docs expired")
  })

  it("a rejected account carries its rejection reason", () => {
    const s = t({ id: "xen_1", status: "REJECTED", rejection_reason: "failed KYB" })
    expect(s.onboarding_state).toBe("REJECTED")
    expect(s.kyc_state).toBe("REJECTED")
    expect(s.rejection_reason).toBe("failed KYB")
  })

  it("an explicit capability denial overrides verification", () => {
    const s = t({ id: "xen_1", status: "LIVE", capabilities: { payouts: false } })
    expect(s.kyc_state).toBe("VERIFIED")
    expect(s.payouts_enabled).toBe(false)
    expect(s.payments_enabled).toBe(true)
  })
})
