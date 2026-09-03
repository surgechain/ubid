import crypto from "crypto"

/**
 * Encrypted secret store.
 *
 * Ruling 3: a Shopify access token is referenced, never stored in an ordinary
 * table. It lives here as AES-256-GCM ciphertext under a key that is not in the
 * database, so a database copy alone does not yield a token.
 *
 * It fails closed. An unset or malformed key is an error at the moment a secret
 * is written or read, not a silent fallback to plaintext — a weak default that
 * becomes a credential is exactly the failure this project has hit before.
 */

const KEY_ENV = "UBID_SECRET_KEY"

export const secretKey = (): Buffer => {
  const raw = process.env[KEY_ENV]
  if (!raw) {
    throw new Error(
      `${KEY_ENV} is not set. The Shopify connector stores access tokens encrypted ` +
      `and refuses to run without a key; generate one with: openssl rand -base64 32`
    )
  }
  const key = Buffer.from(raw, "base64")
  if (key.length !== 32) {
    throw new Error(`${KEY_ENV} must decode to exactly 32 bytes (got ${key.length})`)
  }
  return key
}

/** True when a key is configured and usable. Used by health checks, not by callers. */
export const secretStoreReady = (): boolean => {
  try { secretKey(); return true } catch { return false }
}

const id = (p: string) => `${p}_${crypto.randomBytes(12).toString("hex")}`

export const putSecret = async (
  knex: any,
  { kind, sellerId, value, ref }: { kind: string; sellerId: string; value: string; ref?: string | null }
): Promise<string> => {
  const key = secretKey()
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv)
  const ct = Buffer.concat([cipher.update(value, "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  const secretId = ref || id("uisec")
  await knex.raw(
    `INSERT INTO ubid_secret (id, kind, seller_id, ciphertext, iv, tag)
     VALUES (:id, :k, :s, :c, :iv, :t)
     ON CONFLICT (id) DO UPDATE
       SET ciphertext = EXCLUDED.ciphertext, iv = EXCLUDED.iv, tag = EXCLUDED.tag,
           deleted_at = NULL, updated_at = now()`,
    { id: secretId, k: kind, s: sellerId, c: ct.toString("base64"),
      iv: iv.toString("base64"), t: tag.toString("base64") }
  )
  return secretId
}

export const getSecret = async (knex: any, ref: string | null): Promise<string | null> => {
  if (!ref) return null
  const key = secretKey()
  const { rows } = await knex.raw(
    `SELECT ciphertext, iv, tag FROM ubid_secret WHERE id = :id AND deleted_at IS NULL`,
    { id: ref }
  )
  if (!rows.length) return null
  const r = rows[0]
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(r.iv, "base64"))
  decipher.setAuthTag(Buffer.from(r.tag, "base64"))
  // A tampered ciphertext throws here rather than returning plausible bytes.
  return Buffer.concat([
    decipher.update(Buffer.from(r.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf8")
}

/** Hard delete: revocation and redaction must leave nothing recoverable. */
export const dropSecret = async (knex: any, ref: string | null): Promise<void> => {
  if (!ref) return
  await knex.raw(`DELETE FROM ubid_secret WHERE id = :id`, { id: ref })
}
