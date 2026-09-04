/**
 * Provider payload -> uBid meaning (ADR-009 §3.1).
 *
 * This file is the entire provider-shaped surface. Everything downstream speaks
 * `NormalisedEvent`, so swapping providers replaces this translator and nothing
 * else. Keeping it pure is what makes that claim checkable: it takes a payload
 * and returns a meaning, with no database and no network.
 *
 * ⚠️ Event names are the part of ADR-009 that could not be fully verified from
 * public documentation. They are matched leniently by prefix and the UNKNOWN
 * case is IGNORED rather than guessed at -- an unrecognised event must never be
 * coerced into looking like money.
 */

import type { NormalisedEvent } from "./types"

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.length ? v : undefined

const pick = (payload: Record<string, unknown>, ...keys: string[]): unknown => {
  for (const key of keys) {
    const parts = key.split(".")
    let cur: unknown = payload
    for (const p of parts) {
      cur = typeof cur === "object" && cur !== null ? (cur as Record<string, unknown>)[p] : undefined
    }
    if (cur !== undefined && cur !== null && cur !== "") {
      return cur
    }
  }
  return undefined
}

/**
 * uBid's own correlation ids travel in provider metadata, set when the charge
 * is created. Reading identity out of metadata rather than inferring it from
 * amounts is what stops a provider event being attached to the wrong order.
 */
const correlation = (payload: Record<string, unknown>) => ({
  order_group_id: str(pick(payload, "metadata.ubid_order_group_id", "data.metadata.ubid_order_group_id")),
  order_id: str(pick(payload, "metadata.ubid_order_id", "data.metadata.ubid_order_id")),
  seller_id: str(pick(payload, "metadata.ubid_seller_id", "data.metadata.ubid_seller_id")),
  payment_id: str(pick(payload, "metadata.ubid_payment_id", "data.metadata.ubid_payment_id")),
})

const XENDIT: Array<[RegExp, NormalisedEvent["kind"]]> = [
  [/^(payment|ewallet|qr|virtual_account|card)\..*(succeeded|paid|captured|completed)$/i, "CAPTURE_SUCCEEDED"],
  [/^payment\.capture/i, "CAPTURE_SUCCEEDED"],
  [/refund.*(succeeded|completed)$/i, "REFUND_SUCCEEDED"],
  [/(chargeback|dispute)/i, "CHARGEBACK"],
  [/^payout\..*(succeeded|completed)$/i, "PAYOUT_SUCCEEDED"],
  [/^payout\..*(failed|cancelled|voided)$/i, "PAYOUT_FAILED"],
]

const PAYMONGO: Array<[RegExp, NormalisedEvent["kind"]]> = [
  [/^payment\.paid$/i, "CAPTURE_SUCCEEDED"],
  [/^payment\.refunded$/i, "REFUND_SUCCEEDED"],
  [/^payment\.refund\.updated$/i, "REFUND_SUCCEEDED"],
  [/(chargeback|dispute)/i, "CHARGEBACK"],
  [/^payout\..*(paid|succeeded)$/i, "PAYOUT_SUCCEEDED"],
  [/^payout\..*failed$/i, "PAYOUT_FAILED"],
]

export const translate = (
  provider: string,
  eventType: string,
  payload: Record<string, unknown>
): NormalisedEvent => {
  const table = provider === "xendit" ? XENDIT : provider === "paymongo" ? PAYMONGO : []
  const match = table.find(([re]) => re.test(eventType))
  const kind = match ? match[1] : "IGNORED"

  const referenceId =
    str(pick(payload, "id", "data.id", "capture_id", "refund_id", "payout_id")) ?? ""

  const amount = pick(payload, "amount", "data.attributes.amount", "captured_amount")
  const currency = str(pick(payload, "currency", "data.attributes.currency")) ?? "php"

  return {
    kind,
    reference_id: referenceId,
    currency_code: currency.toLowerCase(),
    amount: typeof amount === "string" || typeof amount === "number" ? amount : undefined,
    ...correlation(payload),
  }
}
