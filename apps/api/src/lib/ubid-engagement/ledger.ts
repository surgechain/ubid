import crypto from "crypto"

import { DuplicateGrant, RewardRejected } from "./errors"
import type { Balance, GrantInput, SqlRunner } from "./types"

export const newEntryId = () => `ubeng_${crypto.randomBytes(12).toString("hex")}`

const GRANT_TYPES = new Set([
  "SPIN_REWARD",
  "CHECKIN_REWARD",
  "MISSION_REWARD",
  "REFERRAL_REWARD",
])

/**
 * Append a rewards entry.
 *
 * Nothing is ever updated or deleted — the database refuses both. A correction
 * is a compensating entry, so the history of what a customer was told they
 * earned stays intact.
 *
 * 🔑 Idempotency is the UNIQUE constraint, not this function. A replayed spin
 * or a double-submitted check-in collides in the schema; were the check here, a
 * second code path could grant twice without touching it.
 */
export const grant = async (
  knex: SqlRunner,
  input: GrantInput
): Promise<{ id: string; duplicate: boolean }> => {
  if (!input.customer_id) {
    throw new RewardRejected("a grant needs a customer")
  }
  if (!Number.isSafeInteger(input.amount_minor) || input.amount_minor === 0) {
    throw new RewardRejected(
      `amount must be a non-zero safe integer in minor units, got ${String(input.amount_minor)}`
    )
  }
  if (GRANT_TYPES.has(input.entry_type) && input.amount_minor < 0) {
    throw new RewardRejected(`${input.entry_type} must credit, not debit`)
  }
  if ((input.entry_type === "SPEND" || input.entry_type === "EXPIRY") && input.amount_minor > 0) {
    throw new RewardRejected(`${input.entry_type} must debit, not credit`)
  }
  if (!/^[a-z]{3}$/.test(input.currency_code)) {
    throw new RewardRejected(`currency must be three lowercase letters, got ${input.currency_code}`)
  }
  if (!input.idempotency_key) {
    throw new RewardRejected("a grant needs an idempotency key")
  }

  const id = newEntryId()
  const { rows } = await knex.raw(
    `INSERT INTO ubid_engagement_ledger_entry
       (id, customer_id, amount_minor, currency_code, entry_type, reason,
        idempotency_key, ref_type, ref_id)
     VALUES (:id, :c, :amt, :cur, :t, :reason, :key, :rt, :ri)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    {
      id,
      c: input.customer_id,
      amt: input.amount_minor,
      cur: input.currency_code,
      t: input.entry_type,
      reason: input.reason ?? null,
      key: input.idempotency_key,
      rt: input.ref_type ?? null,
      ri: input.ref_id ?? null,
    }
  )

  if (rows.length === 0) {
    // The key already granted. Report it rather than returning a fresh id the
    // caller would treat as a new payment.
    return { id: await idForKey(knex, input.idempotency_key), duplicate: true }
  }
  return { id: String(rows[0].id), duplicate: false }
}

const idForKey = async (knex: SqlRunner, key: string): Promise<string> => {
  const { rows } = await knex.raw(
    `SELECT id FROM ubid_engagement_ledger_entry WHERE idempotency_key = :k`,
    { k: key }
  )
  if (!rows[0]) throw new DuplicateGrant(key)
  return String(rows[0].id)
}

/**
 * Balance is the sum of entries, read from the view. There is no balance column
 * that could disagree with the ledger.
 */
export const balanceFor = async (
  knex: SqlRunner,
  customer_id: string,
  currency_code: string
): Promise<Balance> => {
  const { rows } = await knex.raw(
    `SELECT customer_id, currency_code, balance_minor, entry_count
       FROM ubid_engagement_balance
      WHERE customer_id = :c AND currency_code = :cur`,
    { c: customer_id, cur: currency_code }
  )
  const row = rows[0]
  if (!row) {
    return { customer_id, currency_code, balance_minor: 0, entry_count: 0 }
  }
  return {
    customer_id: String(row.customer_id),
    currency_code: String(row.currency_code),
    balance_minor: Number(row.balance_minor),
    entry_count: Number(row.entry_count),
  }
}

/** Spend against the balance, refusing to overdraw. */
export const spend = async (
  knex: SqlRunner,
  args: { customer_id: string; amount_minor: number; currency_code: string; idempotency_key: string; ref_id?: string }
): Promise<{ id: string; duplicate: boolean }> => {
  if (!Number.isSafeInteger(args.amount_minor) || args.amount_minor <= 0) {
    throw new RewardRejected("a spend takes a positive amount, which is recorded as a debit")
  }
  const balance = await balanceFor(knex, args.customer_id, args.currency_code)
  if (balance.balance_minor < args.amount_minor) {
    throw new RewardRejected(
      `balance ${balance.balance_minor} cannot cover ${args.amount_minor}`
    )
  }
  return grant(knex, {
    customer_id: args.customer_id,
    amount_minor: -args.amount_minor,
    currency_code: args.currency_code,
    entry_type: "SPEND",
    idempotency_key: args.idempotency_key,
    ref_type: "order",
    ref_id: args.ref_id ?? null,
  })
}
