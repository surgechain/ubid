/**
 * Which notification provider is reachable on which channel — the decision, on
 * its own, so it can be asserted instead of only being observed.
 *
 * 🔑 Registration is not enablement. F-38 found the framework default sitting
 * in production: `local` on channel `{feed}`, whose `send()` writes one log
 * line and returns `{}`. Every `channel: "email"` request therefore resolved to
 * no provider at all, and nothing said so. The rule here is ADR-010 F-34's:
 * absent credentials means no provider is registered for the channel, so the
 * notification module raises NOT_FOUND and the attempt is recorded as a
 * `failure` row rather than reported as a success.
 *
 * ⛔ Only the exact string 'true' opts in to anything, and the development
 * stub additionally requires a non-production environment — two independent
 * conditions, because either one alone is a single typo away from putting a
 * logger in front of real buyers.
 */

export interface NotificationEnv {
  NODE_ENV?: string
  /** Master switch. Credentials alone do not enable sending. */
  UBID_ENABLE_EMAIL_NOTIFICATIONS?: string
  SENDGRID_API_KEY?: string
  SENDGRID_FROM?: string
  /** Development only: route `email` to the logging provider. */
  UBID_ENABLE_LOCAL_EMAIL?: string
}

export interface ProviderRegistration {
  id: string
  resolve: string
  channels: string[]
}

export interface NotificationProviderPlan {
  registered: ProviderRegistration[]
  refused: Array<{ channel: string; reason: string }>
}

export class EmailProviderRefused extends Error {
  constructor(reason: string) {
    super(`refusing to send buyer email: ${reason}`)
    this.name = "EmailProviderRefused"
  }
}

const isProduction = (env: NotificationEnv) =>
  (env.NODE_ENV ?? "").toLowerCase() === "production"

const optedIn = (value: string | undefined) => value === "true"

/**
 * The in-app operator feed. Kept exactly as the live `notification_provider`
 * row already has it, so declaring the module explicitly does not silently
 * re-channel a provider the admin bell is already reading.
 */
const FEED_PROVIDER: ProviderRegistration = {
  id: "local",
  resolve: "@medusajs/medusa/notification-local",
  channels: ["feed"],
}

export const notificationProviderPlan = (env: NotificationEnv): NotificationProviderPlan => {
  const registered: ProviderRegistration[] = [FEED_PROVIDER]
  const refused: Array<{ channel: string; reason: string }> = []

  if (optedIn(env.UBID_ENABLE_EMAIL_NOTIFICATIONS)) {
    if (env.SENDGRID_API_KEY && env.SENDGRID_FROM) {
      registered.push({
        id: "sendgrid",
        resolve: "@medusajs/medusa/notification-sendgrid",
        channels: ["email"],
      })
      return { registered, refused }
    }
    refused.push({
      channel: "email",
      reason:
        "UBID_ENABLE_EMAIL_NOTIFICATIONS is 'true' but SENDGRID_API_KEY and SENDGRID_FROM are not both set",
    })
    return { registered, refused }
  }

  if (optedIn(env.UBID_ENABLE_LOCAL_EMAIL) && !isProduction(env)) {
    registered.push({
      id: "local-email",
      resolve: "@medusajs/medusa/notification-local",
      channels: ["email"],
    })
    return { registered, refused }
  }

  refused.push({
    channel: "email",
    reason: optedIn(env.UBID_ENABLE_LOCAL_EMAIL)
      ? "UBID_ENABLE_LOCAL_EMAIL is 'true' but NODE_ENV is production"
      : "no email provider configured (UBID_ENABLE_EMAIL_NOTIFICATIONS is not 'true')",
  })
  return { registered, refused }
}

/**
 * Enablement-time guard. Runs on the send path, not only at boot, so a
 * production deployment that reaches the logging stub refuses before a buyer is
 * told something was sent that was not.
 */
export const assertEmailNotFaked = (env: NotificationEnv): void => {
  if (isProduction(env) && optedIn(env.UBID_ENABLE_LOCAL_EMAIL)) {
    throw new EmailProviderRefused(
      "UBID_ENABLE_LOCAL_EMAIL is 'true' while NODE_ENV is production. " +
        "The local provider only writes a log line, so every confirmation would be recorded as delivered and reach no one."
    )
  }
}
