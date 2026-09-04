/**
 * Ledger operations (ADR-008).
 *
 * Sign convention, applied everywhere: an amount is the effect on the claim of
 * the party the row names. `SELLER_GROSS +6000` means the seller is owed 6000.
 * `UBID_COMMISSION -600` means the seller owes uBid 600. `ORDER_PAYMENT` names
 * no seller and records the cash uBid received.
 *
 * Reconciliation therefore is not "every row sums to zero" -- commission is a
 * transfer between two parties, not new money. It is:
 *
 *     ORDER_PAYMENT == Σ(SELLER_GROSS + SHIPPING)
 *
 * with uBid's revenue being Σ|UBID_COMMISSION|.
 */

import { append, entriesForOrderGroup, sellerBalance } from "./repo"
import { sumMinor } from "./money"
import type { LedgerEntry, LedgerEntryInput } from "./types"
import type { OrderGroupAllocation } from "./types"

export class LedgerRuleError extends Error {}

/**
 * How long a seller's earnings are held before they may be withdrawn.
 *
 * Configurable by owner ruling and currently defaulting to none, so behaviour
 * is unchanged until someone sets it deliberately. Reading it per call rather
 * than caching means a change takes effect on the next capture instead of the
 * next deploy — and because availability is a timestamp on the entry, altering
 * it can never retroactively re-hold money already released.
 */
export const holdHours = (env: Record<string, string | undefined> = process.env): number => {
  const raw = env.UBID_PAYOUT_HOLD_HOURS
  if (raw === undefined || raw === "") {
    return 0
  }
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) {
    // A malformed hold must not silently become "no hold": that would release
    // funds early because of a typo.
    throw new LedgerRuleError(`UBID_PAYOUT_HOLD_HOURS is not a non-negative number: '${raw}'`)
  }
  return n
}

const holdFields = (hours: number): { state?: "PENDING"; available_at?: string } =>
  hours > 0
    ? {
        state: "PENDING",
        available_at: new Date(Date.now() + hours * 3600_000).toISOString(),
      }
    : {}

/**
 * Record a confirmed capture. Called from the capture path, never from
 * authorisation: money that has not moved must not appear in the book.
 *
 * `captureId` is the idempotency anchor. Every key derives from it, so the same
 * capture delivered twice writes nothing the second time.
 */
export const recordCapture = async (
  knex: any,
  allocation: OrderGroupAllocation,
  captureId: string,
  hours: number = holdHours()
): Promise<LedgerEntry[]> => {
  if (!captureId) {
    throw new LedgerRuleError("A capture must carry a provider capture id to be idempotent")
  }

  // The hold applies to what the seller EARNS. Commission is uBid's and is
  // debited immediately; holding it would misstate what the seller owes.
  const held = holdFields(hours)

  const common = {
    order_group_id: allocation.order_group_id,
    payment_id: allocation.payment_id,
    capture_id: captureId,
    currency_code: allocation.currency_code,
  }

  const entries: LedgerEntryInput[] = [
    {
      ...common,
      kind: "ORDER_PAYMENT",
      seller_id: null,
      amount_minor: allocation.payment_minor,
      idempotency_key: `capture:${captureId}:payment`,
      metadata: { sellers: allocation.sellers.length },
    },
  ]

  for (const s of allocation.sellers) {
    if (s.gross_minor !== 0) {
      entries.push({
        ...common,
        ...held,
        kind: "SELLER_GROSS",
        seller_id: s.seller_id,
        order_id: s.order_id,
        amount_minor: s.gross_minor,
        idempotency_key: `capture:${captureId}:gross:${s.order_id}`,
      })
    }
    if (s.shipping_minor !== 0) {
      entries.push({
        ...common,
        ...held,
        kind: "SHIPPING",
        seller_id: s.seller_id,
        order_id: s.order_id,
        amount_minor: s.shipping_minor,
        idempotency_key: `capture:${captureId}:shipping:${s.order_id}`,
      })
    }
    if (s.commission_minor !== 0) {
      entries.push({
        ...common,
        kind: "UBID_COMMISSION",
        seller_id: s.seller_id,
        order_id: s.order_id,
        // Debited from the seller: uBid's fee reduces what the seller is owed.
        amount_minor: -s.commission_minor,
        idempotency_key: `capture:${captureId}:commission:${s.order_id}`,
      })
    }
  }

  return append(knex, entries)
}

/**
 * The maximum a given seller may still have refunded on a given order.
 *
 * This is the whole of the cross-seller refund fix (ADR-008 §3.1, ruling 2).
 * It is derived server-side from that seller's own entries; a caller-supplied
 * amount is a *request*, and never establishes authority.
 */
export const refundableMinor = async (
  knex: any,
  sellerId: string,
  orderId: string,
  currencyCode: string
): Promise<number> => {
  const { rows } = await knex.raw(
    `SELECT
       COALESCE(SUM(amount_minor) FILTER (WHERE kind IN ('SELLER_GROSS','SHIPPING')), 0)::bigint AS earned,
       COALESCE(SUM(-amount_minor) FILTER (WHERE kind IN ('REFUND','CHARGEBACK')), 0)::bigint     AS refunded
     FROM ubid_ledger_entry
     WHERE seller_id = :s AND order_id = :o AND currency_code = :c`,
    { s: sellerId, o: orderId, c: currencyCode.toLowerCase() }
  )
  const earned = Number(rows[0]?.earned ?? 0)
  const refunded = Number(rows[0]?.refunded ?? 0)
  return Math.max(0, earned - refunded)
}

/**
 * Record a refund against ONE seller's economics.
 *
 * Refunds the seller's share and releases uBid's commission on that share in
 * proportion, so a refund does not quietly leave uBid holding a fee on money
 * the buyer got back.
 */
export const recordRefund = async (
  knex: any,
  input: {
    seller_id: string
    order_id: string
    order_group_id?: string | null
    payment_id?: string | null
    currency_code: string
    amount_minor: number
    refund_id: string
    reason?: string | null
    kind?: "REFUND" | "CHARGEBACK"
  }
): Promise<LedgerEntry[]> => {
  const currency = input.currency_code.toLowerCase()
  if (!input.refund_id) {
    throw new LedgerRuleError("A refund must carry a refund id to be idempotent")
  }
  if (!Number.isSafeInteger(input.amount_minor) || input.amount_minor <= 0) {
    throw new LedgerRuleError(`Refund amount must be a positive integer of minor units, got ${input.amount_minor}`)
  }

  const cap = await refundableMinor(knex, input.seller_id, input.order_id, currency)
  if (input.amount_minor > cap) {
    throw new LedgerRuleError(
      `Refund of ${input.amount_minor} exceeds seller ${input.seller_id}'s remaining refundable ${cap} on order ${input.order_id}`
    )
  }

  const kind = input.kind ?? "REFUND"
  const entries: LedgerEntryInput[] = [
    {
      kind,
      seller_id: input.seller_id,
      order_id: input.order_id,
      order_group_id: input.order_group_id ?? null,
      payment_id: input.payment_id ?? null,
      refund_id: input.refund_id,
      currency_code: currency,
      amount_minor: -input.amount_minor,
      idempotency_key: `refund:${input.refund_id}:${input.order_id}`,
      reason: input.reason ?? null,
    },
  ]

  // Give back commission in the same proportion as the refunded value, so the
  // seller is not charged a fee on money they no longer received. Integer
  // division truncates toward zero, which favours the seller by at most one
  // centavo and can never invent platform money.
  const { rows } = await knex.raw(
    `SELECT
       COALESCE(SUM(amount_minor) FILTER (WHERE kind IN ('SELLER_GROSS','SHIPPING')), 0)::bigint AS earned,
       COALESCE(SUM(-amount_minor) FILTER (WHERE kind = 'UBID_COMMISSION'), 0)::bigint            AS commission,
       COALESCE(SUM(amount_minor) FILTER (WHERE kind = 'ADJUSTMENT' AND reason = 'commission-reversal'), 0)::bigint AS released
     FROM ubid_ledger_entry
     WHERE seller_id = :s AND order_id = :o AND currency_code = :c`,
    { s: input.seller_id, o: input.order_id, c: currency }
  )
  const earned = Number(rows[0]?.earned ?? 0)
  const commission = Number(rows[0]?.commission ?? 0)
  const released = Number(rows[0]?.released ?? 0)

  if (commission > 0 && earned > 0) {
    const share = Math.floor((commission * input.amount_minor) / earned)
    const releasable = Math.max(0, Math.min(share, commission - released))
    if (releasable > 0) {
      entries.push({
        kind: "ADJUSTMENT",
        seller_id: input.seller_id,
        order_id: input.order_id,
        order_group_id: input.order_group_id ?? null,
        refund_id: input.refund_id,
        currency_code: currency,
        amount_minor: releasable,
        idempotency_key: `refund:${input.refund_id}:${input.order_id}:commission`,
        reason: "commission-reversal",
      })
    }
  }

  return append(knex, entries)
}

/**
 * Reconcile one order group. Returns the difference; zero means the book
 * balances. Exposed so it can be asserted in tests and in an ops check rather
 * than trusted.
 */
export const reconcileOrderGroup = async (
  knex: any,
  orderGroupId: string
): Promise<{ payment_minor: number; attributed_minor: number; difference_minor: number }> => {
  const entries = await entriesForOrderGroup(knex, orderGroupId)
  const payment = sumMinor(
    entries.filter((e) => e.kind === "ORDER_PAYMENT").map((e) => Number(e.amount_minor))
  )
  const attributed = sumMinor(
    entries
      .filter((e) => e.kind === "SELLER_GROSS" || e.kind === "SHIPPING")
      .map((e) => Number(e.amount_minor))
  )
  return {
    payment_minor: payment,
    attributed_minor: attributed,
    difference_minor: payment - attributed,
  }
}

export { sellerBalance }
