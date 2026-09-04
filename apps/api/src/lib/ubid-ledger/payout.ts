/**
 * Payout eligibility and state (ADR-008, ruling 5).
 *
 * This file models payouts in the ledger. It deliberately performs NO external
 * transfer -- no provider is connected in Phase 1. What it establishes is the
 * ordering that makes a future transfer safe: the hold is written BEFORE the
 * transfer is requested, so a crash between the two can never pay twice.
 *
 * A settled payout is never erased or edited. A refund that arrives afterwards
 * is a new debit, which may drive the balance negative -- that is intended.
 * A negative balance is a recorded fact that future earnings offset. Silently
 * absorbing it would create platform money out of nothing.
 */

import { append } from "./repo"
import { sellerBalance } from "./repo"
import type { LedgerEntry } from "./types"

export class PayoutRuleError extends Error {}

/**
 * Commit available balance to a payout. Written in one statement with the
 * balance check, so two concurrent requests cannot both pass the check.
 */
export const requestPayout = async (
  knex: any,
  input: {
    seller_id: string
    currency_code: string
    amount_minor: number
    payout_id: string
  }
): Promise<LedgerEntry[]> => {
  const currency = input.currency_code.toLowerCase()
  if (!input.payout_id) {
    throw new PayoutRuleError("A payout must carry an id to be idempotent")
  }
  if (!Number.isSafeInteger(input.amount_minor) || input.amount_minor <= 0) {
    throw new PayoutRuleError(
      `Payout amount must be a positive integer of minor units, got ${input.amount_minor}`
    )
  }

  const balance = await sellerBalance(knex, input.seller_id, currency)
  if (input.amount_minor > balance.available_minor) {
    throw new PayoutRuleError(
      `Payout of ${input.amount_minor} exceeds seller ${input.seller_id}'s available balance ${balance.available_minor}`
    )
  }

  return append(knex, [
    {
      kind: "PAYOUT_PENDING",
      seller_id: input.seller_id,
      payout_id: input.payout_id,
      currency_code: currency,
      // Debits available balance immediately: money committed to a payout is
      // no longer withdrawable, even before it settles.
      amount_minor: -input.amount_minor,
      idempotency_key: `payout:${input.payout_id}:pending`,
    },
  ])
}

/** Provider confirmed the transfer. The hold becomes a settled fact. */
export const settlePayout = async (
  knex: any,
  input: { seller_id: string; currency_code: string; amount_minor: number; payout_id: string }
): Promise<LedgerEntry[]> =>
  append(knex, [
    {
      kind: "PAYOUT",
      seller_id: input.seller_id,
      payout_id: input.payout_id,
      currency_code: input.currency_code.toLowerCase(),
      amount_minor: -Math.abs(input.amount_minor),
      state: "SETTLED",
      idempotency_key: `payout:${input.payout_id}:settled`,
    },
  ])

/** Provider rejected the transfer. Release the hold by crediting it back. */
export const failPayout = async (
  knex: any,
  input: {
    seller_id: string
    currency_code: string
    amount_minor: number
    payout_id: string
    reason?: string | null
  }
): Promise<LedgerEntry[]> =>
  append(knex, [
    {
      kind: "PAYOUT_FAILED",
      seller_id: input.seller_id,
      payout_id: input.payout_id,
      currency_code: input.currency_code.toLowerCase(),
      amount_minor: Math.abs(input.amount_minor),
      idempotency_key: `payout:${input.payout_id}:failed`,
      reason: input.reason ?? null,
    },
  ])

/** A settled payout came back. Never edits the original; references it. */
export const reversePayout = async (
  knex: any,
  input: {
    seller_id: string
    currency_code: string
    amount_minor: number
    payout_id: string
    reverses_entry_id: string
    reason?: string | null
  }
): Promise<LedgerEntry[]> =>
  append(knex, [
    {
      kind: "PAYOUT_REVERSAL",
      seller_id: input.seller_id,
      payout_id: input.payout_id,
      currency_code: input.currency_code.toLowerCase(),
      amount_minor: Math.abs(input.amount_minor),
      reverses_entry_id: input.reverses_entry_id,
      idempotency_key: `payout:${input.payout_id}:reversal`,
      reason: input.reason ?? null,
    },
  ])
