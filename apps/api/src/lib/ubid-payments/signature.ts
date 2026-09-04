/**
 * Provider webhook authenticity (ADR-009 §4).
 *
 * Nothing reaches the ledger without passing through here.
 *
 * The subtle failure this guards against is not a wrong comparison — it is an
 * ABSENT SECRET. A constant-time compare of two empty buffers returns EQUAL,
 * so an unset environment variable turns "verify the signature" into "accept
 * everything", silently and with the security code apparently still running.
 * That exact defect was found in this fleet's auth layer before. So the absence
 * of a configured secret is refused as a configuration error, and is never
 * allowed to become a successful verification.
 */

import crypto from "crypto"

export class WebhookAuthError extends Error {}
export class WebhookConfigError extends Error {}

/**
 * Constant-time equality that refuses empty input.
 *
 * `crypto.timingSafeEqual` also throws on length mismatch, which leaks length
 * through an exception; comparing digests of the inputs makes every comparison
 * fixed-length and turns a length difference into an ordinary mismatch.
 */
export const secureEquals = (a: string, b: string): boolean => {
  if (!a || !b) {
    return false
  }
  const ha = crypto.createHash("sha256").update(a, "utf8").digest()
  const hb = crypto.createHash("sha256").update(b, "utf8").digest()
  return crypto.timingSafeEqual(ha, hb)
}

export type ProviderId = "xendit" | "paymongo"

type VerifyInput = {
  provider: string
  headers: Record<string, string | string[] | undefined>
  rawBody: string
  /** Injected rather than read from process.env here, so tests are honest. */
  secrets: Record<string, string | undefined>
}

const header = (headers: VerifyInput["headers"], name: string): string => {
  const v = headers[name] ?? headers[name.toLowerCase()]
  if (Array.isArray(v)) {
    // A duplicated security header is not a value to pick from — it is a sign
    // something is rewriting the request.
    throw new WebhookAuthError(`Header ${name} was supplied more than once`)
  }
  return v ?? ""
}

/**
 * Xendit: a per-account shared token in `x-callback-token`. Not a signature
 * over the body, so the token is the entire secret and must be treated as one.
 */
const verifyXendit = (input: VerifyInput): void => {
  const expected = input.secrets.XENDIT_CALLBACK_TOKEN
  if (!expected) {
    throw new WebhookConfigError(
      "XENDIT_CALLBACK_TOKEN is not configured. Refusing to treat an unverifiable webhook as authentic."
    )
  }
  if (!secureEquals(header(input.headers, "x-callback-token"), expected)) {
    throw new WebhookAuthError("Webhook rejected: callback token did not match")
  }
}

/**
 * PayMongo: HMAC-SHA256 over `timestamp.rawBody`, per its signature header.
 *
 * The exact header and separator are marked UNCONFIRMED in ADR-009 §2.2 and
 * must be checked against PayMongo before this is enabled. It is implemented to
 * the documented-common shape and gated behind an explicit secret so that it
 * cannot be switched on by accident.
 */
const verifyPaymongo = (input: VerifyInput): void => {
  const secret = input.secrets.PAYMONGO_WEBHOOK_SECRET
  if (!secret) {
    throw new WebhookConfigError(
      "PAYMONGO_WEBHOOK_SECRET is not configured. Refusing to treat an unverifiable webhook as authentic."
    )
  }
  const raw = header(input.headers, "paymongo-signature")
  if (!raw) {
    throw new WebhookAuthError("Webhook rejected: no signature header")
  }
  const parts = Object.fromEntries(
    raw.split(",").map((p) => {
      const [k, ...rest] = p.trim().split("=")
      return [k, rest.join("=")]
    })
  ) as Record<string, string>

  const timestamp = parts.t
  const signature = parts.te ?? parts.li
  if (!timestamp || !signature) {
    throw new WebhookAuthError("Webhook rejected: signature header is malformed")
  }

  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${input.rawBody}`, "utf8")
    .digest("hex")

  if (!secureEquals(signature, expected)) {
    throw new WebhookAuthError("Webhook rejected: signature did not match")
  }
}

/**
 * Verify, or throw. There is deliberately no boolean return: a caller cannot
 * accidentally ignore a falsy result the way it can ignore an unchecked flag.
 */
export const verifyWebhook = (input: VerifyInput): void => {
  switch (input.provider) {
    case "xendit":
      return verifyXendit(input)
    case "paymongo":
      return verifyPaymongo(input)
    default:
      // An unknown provider is refused rather than passed through unverified.
      throw new WebhookConfigError(`Unknown payment provider '${input.provider}'`)
  }
}
