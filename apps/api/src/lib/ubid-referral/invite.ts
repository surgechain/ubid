import { newCode, newReferralId, normalizeCode } from "./codes"
import { ReferralRejected } from "./errors"
import { referralFlag } from "./rewards"
import { hasOrderHistory } from "./signals"
import type { InviteCode, Referral, SqlRunner } from "./types"

/**
 * Invite links, and the link a signup makes.
 *
 * ⛔ NOTHING IN THIS FILE PAYS ANYTHING. It imports no payout function, it
 * writes to no rewards table, and the row it does write has no amount columns
 * to fill — the migration leaves them NULL until PAID, and a CHECK refuses a
 * PAID row that cannot name the order and the parcel that earned it. That is
 * the plan's rule made structural: there is no code path from "a friend signed
 * up" to money, because the module that handles signups cannot reach one.
 *
 * (The test suite asserts that structurally, by reading this file's own source
 * for a payout import. Keep it absent — including from the prose.)
 *
 * The three refusals the plan names are each checked here AND enforced in the
 * schema. The checks here exist to give the buyer a sentence they can act on;
 * the schema exists because a check in application code loses a race against a
 * concurrent second claim and a constraint does not.
 */

const REFERRAL_COLUMNS = `
  id, referrer_customer_id, referred_customer_id, code, status, linked_at,
  qualifying_order_id, qualifying_shipment_id, qualified_at,
  reward_referrer_minor, reward_referred_minor, currency_code, paid_at,
  refused_reason`

const asDate = (value: unknown): Date | null =>
  value instanceof Date ? value : value ? new Date(String(value)) : null

export const rowToReferral = (row: Record<string, unknown>): Referral => ({
  id: String(row.id),
  referrer_customer_id: String(row.referrer_customer_id),
  referred_customer_id: String(row.referred_customer_id),
  code: String(row.code),
  status: String(row.status) as Referral["status"],
  linked_at: asDate(row.linked_at) ?? new Date(0),
  qualifying_order_id: row.qualifying_order_id ? String(row.qualifying_order_id) : null,
  qualifying_shipment_id: row.qualifying_shipment_id
    ? String(row.qualifying_shipment_id)
    : null,
  qualified_at: asDate(row.qualified_at),
  reward_referrer_minor:
    row.reward_referrer_minor === null || row.reward_referrer_minor === undefined
      ? null
      : Number(row.reward_referrer_minor),
  reward_referred_minor:
    row.reward_referred_minor === null || row.reward_referred_minor === undefined
      ? null
      : Number(row.reward_referred_minor),
  currency_code: row.currency_code ? String(row.currency_code) : null,
  paid_at: asDate(row.paid_at),
  refused_reason: row.refused_reason ? String(row.refused_reason) : null,
})

/** The referrer's live invite code, if they have one. Creates nothing. */
export const inviteCodeFor = async (
  knex: SqlRunner,
  referrer_customer_id: string
): Promise<InviteCode | null> => {
  const { rows } = await knex.raw(
    `SELECT code, referrer_customer_id, created_at, revoked_at
       FROM ubid_referral_code
      WHERE referrer_customer_id = :c AND revoked_at IS NULL`,
    { c: referrer_customer_id }
  )
  const row = rows[0]
  if (!row) return null
  return {
    code: String(row.code),
    referrer_customer_id: String(row.referrer_customer_id),
    created_at: asDate(row.created_at) ?? new Date(0),
    revoked_at: asDate(row.revoked_at),
  }
}

/**
 * The referrer's invite code, created on first ask.
 *
 * Idempotent by the partial unique index: two concurrent requests from the same
 * account end up sharing one code rather than minting two live links.
 */
export const ensureInviteCode = async (
  knex: SqlRunner,
  referrer_customer_id: string
): Promise<InviteCode> => {
  if (!referrer_customer_id) {
    throw new ReferralRejected("NO_ACCOUNT", "an invite code belongs to an account")
  }
  const flag = await referralFlag(knex)
  if (!flag.enabled) {
    throw new ReferralRejected(
      "FEATURE_OFF",
      "referral invites are switched off; no code is issued while they are"
    )
  }

  const existing = await inviteCodeFor(knex, referrer_customer_id)
  if (existing) return existing

  // A code collision is a 1-in-26^8 event, so the retry exists for correctness
  // rather than for throughput: the loop must not be the thing that gives a
  // second referrer somebody else's link.
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = newCode()
    const { rows } = await knex.raw(
      `INSERT INTO ubid_referral_code (code, referrer_customer_id)
       VALUES (:code, :c)
       ON CONFLICT DO NOTHING
       RETURNING code, referrer_customer_id, created_at, revoked_at`,
      { code, c: referrer_customer_id }
    )
    if (rows[0]) {
      return {
        code: String(rows[0].code),
        referrer_customer_id: String(rows[0].referrer_customer_id),
        created_at: asDate(rows[0].created_at) ?? new Date(),
        revoked_at: null,
      }
    }
    // Either the code collided or a concurrent request won the per-referrer
    // index. The second is the common case and resolves to their code.
    const won = await inviteCodeFor(knex, referrer_customer_id)
    if (won) return won
  }
  throw new ReferralRejected(
    "UNKNOWN_CODE",
    "could not allocate an invite code after five attempts"
  )
}

export const revokeInviteCode = async (
  knex: SqlRunner,
  code: string
): Promise<boolean> => {
  const { rows } = await knex.raw(
    `UPDATE ubid_referral_code SET revoked_at = now()
      WHERE code = :code AND revoked_at IS NULL
      RETURNING code`,
    { code }
  )
  return rows.length > 0
}

export const referralForReferred = async (
  knex: SqlRunner,
  referred_customer_id: string
): Promise<Referral | null> => {
  const { rows } = await knex.raw(
    `SELECT ${REFERRAL_COLUMNS} FROM ubid_referral WHERE referred_customer_id = :c`,
    { c: referred_customer_id }
  )
  return rows[0] ? rowToReferral(rows[0]) : null
}

export const referralsByReferrer = async (
  knex: SqlRunner,
  referrer_customer_id: string,
  limit = 50
): Promise<Referral[]> => {
  const { rows } = await knex.raw(
    `SELECT ${REFERRAL_COLUMNS} FROM ubid_referral
      WHERE referrer_customer_id = :c
      ORDER BY linked_at DESC
      LIMIT :lim`,
    { c: referrer_customer_id, lim: Math.max(1, Math.min(200, limit)) }
  )
  return rows.map(rowToReferral)
}

/**
 * Tie a new account to an invite code. Pays nothing.
 *
 * The returned referral is always `status: "LINKED"` — the only status this
 * function can produce. What happens next is decided by a carrier and a
 * payment, not by anything a signup can say.
 */
export const linkReferral = async (
  knex: SqlRunner,
  args: { code: unknown; referred_customer_id: string }
): Promise<Referral> => {
  if (!args.referred_customer_id) {
    throw new ReferralRejected("NO_ACCOUNT", "a referral needs the account being referred")
  }

  const flag = await referralFlag(knex)
  if (!flag.enabled) {
    // Fail closed: an off feature links nobody, so switching it on later cannot
    // find a backlog of accounts claiming credit for signups it never ran.
    throw new ReferralRejected(
      "FEATURE_OFF",
      "referral invites are switched off; this code links nothing"
    )
  }

  const code = normalizeCode(args.code)
  if (!code) {
    throw new ReferralRejected("UNKNOWN_CODE", "that is not an invite code")
  }

  const { rows: codeRows } = await knex.raw(
    `SELECT code, referrer_customer_id, revoked_at FROM ubid_referral_code WHERE code = :code`,
    { code }
  )
  const codeRow = codeRows[0]
  if (!codeRow) {
    throw new ReferralRejected("UNKNOWN_CODE", `no invite exists for code ${code}`)
  }
  if (codeRow.revoked_at) {
    throw new ReferralRejected("REVOKED_CODE", `invite code ${code} is no longer live`)
  }
  const referrer_customer_id = String(codeRow.referrer_customer_id)

  // 🔑 SELF-REFERRAL.
  if (referrer_customer_id === args.referred_customer_id) {
    throw new ReferralRejected(
      "SELF_REFERRAL",
      "an account cannot refer itself; a referral pays for a new buyer, not for a second visit"
    )
  }

  // 🔑 RE-REFERRAL — already claimed an invite.
  const already = await referralForReferred(knex, args.referred_customer_id)
  if (already) {
    throw new ReferralRejected(
      "ALREADY_REFERRED",
      `this account was already referred by ${already.referrer_customer_id}; an account is referred once`
    )
  }

  // 🔑 MUTUAL REFERRAL.
  const { rows: mutualRows } = await knex.raw(
    `SELECT id FROM ubid_referral
      WHERE referrer_customer_id = :referred AND referred_customer_id = :referrer`,
    { referred: args.referred_customer_id, referrer: referrer_customer_id }
  )
  if (mutualRows[0]) {
    throw new ReferralRejected(
      "MUTUAL_REFERRAL",
      `${referrer_customer_id} was referred by this account; two accounts cannot refer each other`
    )
  }

  // 🔑 RE-REFERRAL — an existing customer being passed off as a new friend.
  let existingCustomer: boolean
  try {
    existingCustomer = await hasOrderHistory(knex, args.referred_customer_id)
  } catch (e) {
    // Cannot establish that this account is new, so it is not treated as new.
    throw new ReferralRejected(
      "EXISTING_CUSTOMER",
      `could not establish whether this account has bought before: ${e instanceof Error ? e.message : String(e)}`
    )
  }
  if (existingCustomer) {
    throw new ReferralRejected(
      "EXISTING_CUSTOMER",
      "this account has already ordered; an existing customer cannot be referred"
    )
  }

  const id = newReferralId()
  try {
    const { rows } = await knex.raw(
      `INSERT INTO ubid_referral (id, referrer_customer_id, referred_customer_id, code, status)
       VALUES (:id, :referrer, :referred, :code, 'LINKED')
       ON CONFLICT (referred_customer_id) DO NOTHING
       RETURNING ${REFERRAL_COLUMNS}`,
      { id, referrer: referrer_customer_id, referred: args.referred_customer_id, code }
    )
    if (rows[0]) return rowToReferral(rows[0])
  } catch (e) {
    throw translate(e, referrer_customer_id, args.referred_customer_id)
  }

  // Lost the race to a concurrent claim. The index decided; report what it
  // decided rather than inserting a second link.
  const won = await referralForReferred(knex, args.referred_customer_id)
  if (won) {
    throw new ReferralRejected(
      "ALREADY_REFERRED",
      `this account was already referred by ${won.referrer_customer_id}; an account is referred once`
    )
  }
  throw new ReferralRejected("UNKNOWN_CODE", "the referral could not be recorded")
}

/**
 * Turn a constraint violation back into the refusal it represents.
 *
 * The schema is the authority on all three rules, so a code path that reached
 * the INSERT with a check the application missed must still surface the right
 * sentence rather than a 500.
 */
const translate = (e: unknown, referrer: string, referred: string): Error => {
  const message = e instanceof Error ? e.message : String(e)
  if (/cannot refer each other/i.test(message)) {
    return new ReferralRejected(
      "MUTUAL_REFERRAL",
      `${referrer} and ${referred} cannot refer each other`
    )
  }
  if (/ubid_rf_not_self_ck/i.test(message)) {
    return new ReferralRejected("SELF_REFERRAL", "an account cannot refer itself")
  }
  if (/ubid_rf_one_per_referred_uk/i.test(message)) {
    return new ReferralRejected(
      "ALREADY_REFERRED",
      "this account was already referred; an account is referred once"
    )
  }
  // Not one of the referral rules — a real database fault, surfaced as itself.
  return e instanceof Error ? e : new Error(message)
}
