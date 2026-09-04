import crypto from "crypto"

import {
  WebhookAuthError,
  WebhookConfigError,
  secureEquals,
  verifyWebhook,
} from "../signature"

describe("webhook authenticity", () => {
  describe("the empty-secret trap", () => {
    it("REFUSES to verify when the Xendit token is unset", () => {
      // A constant-time compare of two empty buffers returns EQUAL, so an unset
      // secret would otherwise turn "verify" into "accept everything" with the
      // security code still apparently running.
      expect(() =>
        verifyWebhook({
          provider: "xendit",
          headers: { "x-callback-token": "" },
          rawBody: "{}",
          secrets: {},
        })
      ).toThrow(WebhookConfigError)
    })

    it("REFUSES an empty token even when the secret is empty too", () => {
      expect(secureEquals("", "")).toBe(false)
      expect(secureEquals("abc", "")).toBe(false)
      expect(secureEquals("", "abc")).toBe(false)
    })

    it("REFUSES to verify when the PayMongo secret is unset", () => {
      expect(() =>
        verifyWebhook({
          provider: "paymongo",
          headers: { "paymongo-signature": "t=1,te=deadbeef" },
          rawBody: "{}",
          secrets: {},
        })
      ).toThrow(WebhookConfigError)
    })
  })

  describe("xendit", () => {
    const secrets = { XENDIT_CALLBACK_TOKEN: "tok_live_secret" }

    it("accepts a matching callback token", () => {
      expect(() =>
        verifyWebhook({
          provider: "xendit",
          headers: { "x-callback-token": "tok_live_secret" },
          rawBody: "{}",
          secrets,
        })
      ).not.toThrow()
    })

    it("REFUSES a wrong token", () => {
      expect(() =>
        verifyWebhook({
          provider: "xendit",
          headers: { "x-callback-token": "tok_wrong" },
          rawBody: "{}",
          secrets,
        })
      ).toThrow(WebhookAuthError)
    })

    it("REFUSES a missing token", () => {
      expect(() =>
        verifyWebhook({ provider: "xendit", headers: {}, rawBody: "{}", secrets })
      ).toThrow(WebhookAuthError)
    })

    it("REFUSES a duplicated security header rather than picking one", () => {
      expect(() =>
        verifyWebhook({
          provider: "xendit",
          headers: { "x-callback-token": ["tok_live_secret", "tok_wrong"] },
          rawBody: "{}",
          secrets,
        })
      ).toThrow(/more than once/)
    })

    it("does not leak length through an exception on a short token", () => {
      // timingSafeEqual throws on length mismatch; hashing first makes every
      // comparison fixed-length so a wrong length is an ordinary mismatch.
      expect(() =>
        verifyWebhook({
          provider: "xendit",
          headers: { "x-callback-token": "x" },
          rawBody: "{}",
          secrets,
        })
      ).toThrow(WebhookAuthError)
    })
  })

  describe("paymongo", () => {
    const secret = "whsk_test"
    const body = JSON.stringify({ data: { id: "evt_1" } })
    const sign = (ts: string, b: string) =>
      crypto.createHmac("sha256", secret).update(`${ts}.${b}`, "utf8").digest("hex")

    it("accepts a correct HMAC over timestamp and raw body", () => {
      const ts = "1788500000"
      expect(() =>
        verifyWebhook({
          provider: "paymongo",
          headers: { "paymongo-signature": `t=${ts},te=${sign(ts, body)}` },
          rawBody: body,
          secrets: { PAYMONGO_WEBHOOK_SECRET: secret },
        })
      ).not.toThrow()
    })

    it("REFUSES when the body has been altered", () => {
      const ts = "1788500000"
      expect(() =>
        verifyWebhook({
          provider: "paymongo",
          headers: { "paymongo-signature": `t=${ts},te=${sign(ts, body)}` },
          rawBody: JSON.stringify({ data: { id: "evt_TAMPERED" } }),
          secrets: { PAYMONGO_WEBHOOK_SECRET: secret },
        })
      ).toThrow(WebhookAuthError)
    })

    it("REFUSES a malformed signature header", () => {
      expect(() =>
        verifyWebhook({
          provider: "paymongo",
          headers: { "paymongo-signature": "garbage" },
          rawBody: body,
          secrets: { PAYMONGO_WEBHOOK_SECRET: secret },
        })
      ).toThrow(/malformed/)
    })
  })

  it("REFUSES an unknown provider rather than passing it through unverified", () => {
    expect(() =>
      verifyWebhook({ provider: "definitely-not-a-provider", headers: {}, rawBody: "{}", secrets: {} })
    ).toThrow(WebhookConfigError)
  })
})
