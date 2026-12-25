/**
 * The registration decision, on its own.
 *
 * F-38's defect was not a wrong provider — it was that "a provider is
 * registered" and "email can be delivered" were never the same question. These
 * assertions keep them separate.
 */

import {
  assertEmailNotFaked,
  EmailProviderRefused,
  notificationProviderPlan,
} from "../bootstrap"

const emailProvider = (env: Parameters<typeof notificationProviderPlan>[0]) =>
  notificationProviderPlan(env).registered.find((p) => p.channels.includes("email"))

describe("notificationProviderPlan", () => {
  it("keeps local on the feed channel in every configuration", () => {
    for (const env of [
      {},
      { UBID_ENABLE_LOCAL_EMAIL: "true" },
      { UBID_ENABLE_EMAIL_NOTIFICATIONS: "true", SENDGRID_API_KEY: "k", SENDGRID_FROM: "a@b.c" },
    ]) {
      const feed = notificationProviderPlan(env).registered.find((p) =>
        p.channels.includes("feed")
      )
      expect(feed).toMatchObject({ id: "local", channels: ["feed"] })
    }
  })

  it("registers no email provider with no configuration at all", () => {
    const plan = notificationProviderPlan({})
    expect(emailProvider({})).toBeUndefined()
    expect(plan.refused).toEqual([
      {
        channel: "email",
        reason: "no email provider configured (UBID_ENABLE_EMAIL_NOTIFICATIONS is not 'true')",
      },
    ])
  })

  it("refuses the email channel when opted in without credentials", () => {
    const env = { UBID_ENABLE_EMAIL_NOTIFICATIONS: "true" }
    expect(emailProvider(env)).toBeUndefined()
    expect(notificationProviderPlan(env).refused[0].reason).toMatch(/SENDGRID_API_KEY/)
  })

  it("refuses the email channel when only one credential is present", () => {
    expect(
      emailProvider({ UBID_ENABLE_EMAIL_NOTIFICATIONS: "true", SENDGRID_API_KEY: "k" })
    ).toBeUndefined()
    expect(
      emailProvider({ UBID_ENABLE_EMAIL_NOTIFICATIONS: "true", SENDGRID_FROM: "a@b.c" })
    ).toBeUndefined()
  })

  it("registers sendgrid only with the opt-in and both credentials", () => {
    expect(
      emailProvider({
        UBID_ENABLE_EMAIL_NOTIFICATIONS: "true",
        SENDGRID_API_KEY: "k",
        SENDGRID_FROM: "a@b.c",
      })
    ).toMatchObject({ id: "sendgrid", channels: ["email"] })
  })

  it("ignores credentials without the opt-in", () => {
    expect(
      emailProvider({ SENDGRID_API_KEY: "k", SENDGRID_FROM: "a@b.c" })
    ).toBeUndefined()
  })

  it("treats only the exact string 'true' as an opt-in", () => {
    for (const value of ["TRUE", "True", "1", "yes", "", " true"]) {
      expect(
        emailProvider({
          UBID_ENABLE_EMAIL_NOTIFICATIONS: value,
          SENDGRID_API_KEY: "k",
          SENDGRID_FROM: "a@b.c",
        })
      ).toBeUndefined()
      expect(emailProvider({ UBID_ENABLE_LOCAL_EMAIL: value })).toBeUndefined()
    }
  })

  it("allows the logging stub on email in development only", () => {
    expect(
      emailProvider({ UBID_ENABLE_LOCAL_EMAIL: "true", NODE_ENV: "development" })
    ).toMatchObject({ id: "local-email", channels: ["email"] })

    const production = { UBID_ENABLE_LOCAL_EMAIL: "true", NODE_ENV: "production" }
    expect(emailProvider(production)).toBeUndefined()
    expect(notificationProviderPlan(production).refused[0].reason).toMatch(/NODE_ENV is production/)
  })

  it("never puts two providers on the same channel", () => {
    const env = {
      UBID_ENABLE_EMAIL_NOTIFICATIONS: "true",
      SENDGRID_API_KEY: "k",
      SENDGRID_FROM: "a@b.c",
      UBID_ENABLE_LOCAL_EMAIL: "true",
    }
    const channels = notificationProviderPlan(env).registered.flatMap((p) => p.channels)
    expect(new Set(channels).size).toBe(channels.length)
  })
})

describe("assertEmailNotFaked", () => {
  it("refuses the logging stub in production", () => {
    expect(() =>
      assertEmailNotFaked({ NODE_ENV: "production", UBID_ENABLE_LOCAL_EMAIL: "true" })
    ).toThrow(EmailProviderRefused)
  })

  it("permits every other combination", () => {
    for (const env of [
      { NODE_ENV: "production" },
      { NODE_ENV: "development", UBID_ENABLE_LOCAL_EMAIL: "true" },
      { NODE_ENV: "production", UBID_ENABLE_EMAIL_NOTIFICATIONS: "true" },
      {},
    ]) {
      expect(() => assertEmailNotFaked(env)).not.toThrow()
    }
  })
})
