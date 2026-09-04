/**
 * Ledger persistence (ADR-008).
 *
 * Every write goes through `append`, and `append` is idempotent by virtue of a
 * UNIQUE constraint in the schema rather than a check in this file. A check
 * here would race; the constraint cannot.
 */

import crypto from "crypto"

import type { LedgerEntry, LedgerEntryInput, SellerBalance } from "./types"

export const newLedgerId = () => `ubl_${crypto.randomBytes(12).toString("hex")}`

export class LedgerWriteError extends Error {}

const assertWritable = (entry: LedgerEntryInput): void => {
  if (!Number.isSafeInteger(entry.amount_minor)) {
    throw new LedgerWriteError(
      `amount_minor must be a safe integer of minor units, got ${entry.amount_minor}`
    )
  }
  if (entry.amount_minor === 0) {
    throw new LedgerWriteError("A zero-amount ledger entry is never meaningful")
  }
  if (!entry.idempotency_key) {
    throw new LedgerWriteError(`${entry.kind} entry has no idempotency key`)
  }
  if (entry.kind !== "ORDER_PAYMENT" && !entry.seller_id) {
    throw new LedgerWriteError(`${entry.kind} must name a seller`)
  }
}

/**
 * Append entries. Returns the rows that were newly written.
 *
 * A key that already exists is skipped, not updated -- that is what makes a
 * replayed webhook harmless. `ON CONFLICT DO NOTHING` plus `RETURNING` reports
 * exactly what landed, so a caller can tell a first delivery from a replay
 * instead of guessing.
 *
 * All entries in one call share one statement and therefore one transaction:
 * a payment's seller shares and commissions land together or not at all.
 */
export const append = async (
  knex: any,
  entries: LedgerEntryInput[]
): Promise<LedgerEntry[]> => {
  if (!entries.length) {
    return []
  }
  entries.forEach(assertWritable)

  const rows = entries.map((e) => ({
    id: newLedgerId(),
    kind: e.kind,
    state: e.state ?? "AVAILABLE",
    available_at: e.available_at ?? null,
    seller_id: e.seller_id ?? null,
    order_id: e.order_id ?? null,
    order_group_id: e.order_group_id ?? null,
    payment_id: e.payment_id ?? null,
    capture_id: e.capture_id ?? null,
    refund_id: e.refund_id ?? null,
    payout_id: e.payout_id ?? null,
    currency_code: e.currency_code.toLowerCase(),
    amount_minor: e.amount_minor,
    idempotency_key: e.idempotency_key,
    reverses_entry_id: e.reverses_entry_id ?? null,
    reason: e.reason ?? null,
    metadata: JSON.stringify(e.metadata ?? {}),
  }))

  const { rows: written } = await knex.raw(
    `INSERT INTO ubid_ledger_entry
       (id, kind, state, seller_id, order_id, order_group_id, payment_id,
        capture_id, refund_id, payout_id, currency_code, amount_minor,
        idempotency_key, reverses_entry_id, reason, metadata, available_at)
     SELECT x.id, x.kind, x.state, x.seller_id, x.order_id, x.order_group_id,
            x.payment_id, x.capture_id, x.refund_id, x.payout_id,
            x.currency_code, x.amount_minor::bigint, x.idempotency_key,
            x.reverses_entry_id, x.reason, x.metadata::jsonb, x.available_at
       FROM json_to_recordset(:payload::json) AS x(
            id text, kind text, state text, seller_id text, order_id text,
            order_group_id text, payment_id text, capture_id text,
            refund_id text, payout_id text, currency_code text,
            amount_minor bigint, idempotency_key text,
            reverses_entry_id text, reason text, metadata text,
            available_at timestamptz)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING *`,
    { payload: JSON.stringify(rows) }
  )

  return written
}

export const entriesForOrderGroup = async (
  knex: any,
  orderGroupId: string
): Promise<LedgerEntry[]> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_ledger_entry WHERE order_group_id = :g ORDER BY created_at, id`,
    { g: orderGroupId }
  )
  return rows
}

export const entriesForOrder = async (knex: any, orderId: string): Promise<LedgerEntry[]> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_ledger_entry WHERE order_id = :o ORDER BY created_at, id`,
    { o: orderId }
  )
  return rows
}

/**
 * A seller's balance, derived. There is no stored balance to disagree with the
 * entries, which is why nothing in this module can "set" one.
 */
export const sellerBalance = async (
  knex: any,
  sellerId: string,
  currencyCode: string
): Promise<SellerBalance> => {
  const { rows } = await knex.raw(
    `SELECT seller_id, currency_code,
            COALESCE(available_minor, 0)::bigint AS available_minor,
            COALESCE(pending_minor, 0)::bigint   AS pending_minor,
            COALESCE(balance_minor, 0)::bigint   AS balance_minor,
            COALESCE(lifetime_minor, 0)::bigint  AS lifetime_minor
       FROM ubid_seller_balance
      WHERE seller_id = :s AND currency_code = :c`,
    { s: sellerId, c: currencyCode.toLowerCase() }
  )
  const row = rows[0]
  if (!row) {
    return {
      seller_id: sellerId,
      currency_code: currencyCode.toLowerCase(),
      available_minor: 0,
      pending_minor: 0,
      balance_minor: 0,
      lifetime_minor: 0,
    }
  }
  return {
    seller_id: row.seller_id,
    currency_code: row.currency_code,
    available_minor: Number(row.available_minor),
    pending_minor: Number(row.pending_minor),
    balance_minor: Number(row.balance_minor),
    lifetime_minor: Number(row.lifetime_minor),
  }
}
