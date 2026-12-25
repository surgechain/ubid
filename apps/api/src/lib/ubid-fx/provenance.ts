/**
 * F-38 · Constructing a provenance record, and refusing one that is not.
 *
 * The DDL in ops/migrations/2026-12-25-ubid-fx-provenance.sql refuses the same
 * shapes at the table. This file exists so the refusal also happens before a
 * write is attempted, with a message that names what is missing, and so the
 * one rule the DDL cannot express — a rate observed in the future — is
 * enforced somewhere. (`now()` is not IMMUTABLE, so it cannot appear in a
 * CHECK constraint.)
 *
 * Nothing here converts anything. There is no function in this library that
 * takes an amount and a multiplier and returns a peso price, and that absence
 * is the point: a peso figure enters only as an amount that already existed,
 * with a record of where it came from.
 */

import { FxProvenanceRejected } from "./errors"
import type {
  FxConvertedProvenance,
  FxRateObservation,
  PriceProvenance,
  SellerSetProvenance,
} from "./types"

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const CURRENCY = /^[a-z]{3}$/

const blank = (v: unknown): boolean =>
  typeof v !== "string" || v.trim().length === 0

/** The earliest date a rate quote could plausibly concern this marketplace. */
export const EARLIEST_OBSERVATION = "2020-01-01"

export function assertFxRateObservation(
  rate: FxRateObservation,
  today: string = new Date().toISOString().slice(0, 10)
): void {
  if (blank(rate.id)) {
    throw new FxProvenanceRejected("an FX observation needs an id")
  }
  if (!CURRENCY.test(rate.base_currency) || !CURRENCY.test(rate.quote_currency)) {
    throw new FxProvenanceRejected(
      `${rate.base_currency}->${rate.quote_currency} is not a pair of three-letter lowercase currency codes`
    )
  }
  if (rate.base_currency === rate.quote_currency) {
    throw new FxProvenanceRejected(
      `${rate.base_currency} to itself is not a conversion`
    )
  }
  if (!Number.isFinite(rate.rate) || rate.rate <= 0) {
    throw new FxProvenanceRejected(`${rate.rate} is not a positive rate`)
  }
  if (blank(rate.source)) {
    throw new FxProvenanceRejected(
      "an FX observation must name the source that published it; a rate with no source is a multiplier"
    )
  }
  if (blank(rate.recorded_by)) {
    throw new FxProvenanceRejected(
      "an FX observation must name who recorded it"
    )
  }
  assertObservedDate(rate.observed_date, today)
}

function assertObservedDate(observed: string, today: string): void {
  if (!ISO_DATE.test(observed ?? "")) {
    throw new FxProvenanceRejected(
      `${observed ?? "(none)"} is not an ISO observation date; a rate without a date is a multiplier`
    )
  }
  if (observed < EARLIEST_OBSERVATION) {
    throw new FxProvenanceRejected(
      `${observed} predates ${EARLIEST_OBSERVATION}; that is a typo, not an observation`
    )
  }
  // The one rule a CHECK constraint cannot carry.
  if (observed > today) {
    throw new FxProvenanceRejected(
      `${observed} is in the future; nobody has observed it yet`
    )
  }
}

export function sellerSet(
  input: Omit<SellerSetProvenance, "basis">
): SellerSetProvenance {
  const record: SellerSetProvenance = { ...input, basis: "SELLER_SET" }
  assertProvenance(record)
  return record
}

export function fxConverted(
  input: Omit<FxConvertedProvenance, "basis">,
  today?: string
): FxConvertedProvenance {
  const record: FxConvertedProvenance = { ...input, basis: "FX_CONVERTED" }
  assertProvenance(record, today)
  return record
}

/**
 * The gate, applied to one record.
 *
 * An FX_CONVERTED record missing the rate, the source or the observed date is
 * refused here and refused again by ubid_pp_fx_shape_ck. Both, because the
 * first gives a legible reason and the second cannot be bypassed by a caller
 * that forgot to ask.
 */
export function assertProvenance(
  record: PriceProvenance,
  today: string = new Date().toISOString().slice(0, 10)
): void {
  if (blank(record.price_id)) {
    throw new FxProvenanceRejected("a provenance record must name a price")
  }
  if (!CURRENCY.test(record.currency_code ?? "")) {
    throw new FxProvenanceRejected(
      `${record.currency_code} is not a three-letter lowercase currency code`
    )
  }
  if (blank(record.recorded_by)) {
    throw new FxProvenanceRejected(
      `provenance for ${record.price_id} names nobody as its recorder`
    )
  }

  if (record.basis === "SELLER_SET") {
    if (blank(record.set_by) || blank(record.reference)) {
      throw new FxProvenanceRejected(
        `a seller-set price must name who set it and what it references (${record.price_id})`
      )
    }
    return
  }

  if (record.basis === "FX_CONVERTED") {
    if (blank(record.fx_rate_id)) {
      throw new FxProvenanceRejected(
        `an FX-converted price must point at a recorded observation in ubid_fx_rate (${record.price_id})`
      )
    }
    if (!Number.isFinite(record.rate) || record.rate <= 0) {
      throw new FxProvenanceRejected(
        `an FX-converted price must carry the rate it was converted at; got ${record.rate} (${record.price_id})`
      )
    }
    if (blank(record.rate_source)) {
      throw new FxProvenanceRejected(
        `an FX-converted price must name the FX source; a rate with no source is a hardcoded multiplier (${record.price_id})`
      )
    }
    if (!CURRENCY.test(record.base_currency ?? "")) {
      throw new FxProvenanceRejected(
        `${record.base_currency} is not a currency the price could have been converted from (${record.price_id})`
      )
    }
    if (record.base_currency === record.currency_code) {
      throw new FxProvenanceRejected(
        `${record.currency_code} converted from itself is not a conversion (${record.price_id})`
      )
    }
    assertObservedDate(record.observed_date, today)
    return
  }

  throw new FxProvenanceRejected(
    `${(record as { basis: string }).basis} is not an admissible basis; a price is SELLER_SET or FX_CONVERTED, and absence reads as UNKNOWN`
  )
}
