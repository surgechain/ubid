import crypto from "crypto"

/**
 * Every signature Shopify asks us to check, and the one we issue ourselves.
 *
 * All comparisons are constant-time over buffers of equal length. A length
 * mismatch is answered before the compare, because timingSafeEqual throws on
 * unequal lengths and a thrown comparison is not a verdict.
 */

const eq = (a: Buffer, b: Buffer): boolean =>
  a.length === b.length && crypto.timingSafeEqual(a, b)

/**
 * Webhook authenticity: base64 HMAC-SHA256 of the RAW request body under the
 * app's client secret. The raw bytes matter — re-serialising the parsed JSON
 * changes key order and whitespace and fails against a genuine delivery.
 */
export const verifyWebhookHmac = (rawBody: Buffer | null, header: unknown, secret: string): boolean => {
  if (!rawBody || !rawBody.length) return false
  if (typeof header !== "string" || !header) return false
  if (!secret) return false
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest()
  let given: Buffer
  try { given = Buffer.from(header, "base64") } catch { return false }
  return eq(expected, given)
}

/**
 * OAuth redirect authenticity: hex HMAC-SHA256 over the query string with
 * `hmac` removed and the remaining parameters sorted by key.
 */
export const verifyOauthHmac = (query: Record<string, any>, secret: string): boolean => {
  const given = query?.hmac
  if (typeof given !== "string" || !given || !secret) return false
  const message = Object.keys(query)
    .filter((k) => k !== "hmac" && k !== "signature")
    .sort()
    .map((k) => `${k}=${Array.isArray(query[k]) ? query[k].join(",") : query[k]}`)
    .join("&")
  const expected = crypto.createHmac("sha256", secret).update(message).digest()
  let g: Buffer
  try { g = Buffer.from(given, "hex") } catch { return false }
  return eq(expected, g)
}

/**
 * Our own `state`. The value handed to Shopify is a random nonce; only its
 * hash is stored, so a leaked database row cannot be replayed as a callback.
 */
export const newState = (): { state: string; hash: string } => {
  const state = crypto.randomBytes(32).toString("hex")
  return { state, hash: hashState(state) }
}

export const hashState = (state: string): string =>
  crypto.createHash("sha256").update(state).digest("hex")
