/**
 * F-38 · The vocabulary of the peso-price launch gate.
 *
 * Three states, and only three. A price is SELLER_SET (a person set it),
 * FX_CONVERTED (a recorded observation of a rate, carrying that rate, its
 * source and the date it was observed), or UNKNOWN. UNKNOWN is not storable —
 * see ops/migrations/2026-12-25-ubid-fx-provenance.sql — it is what the absence
 * of a provenance row reads as, which is why a backfill cannot satisfy the gate
 * by writing rows that assert nothing.
 */

export type ProvenanceBasis = "SELLER_SET" | "FX_CONVERTED"

/** What the database can answer about a price, absence included. */
export type ProvenanceState = ProvenanceBasis | "UNKNOWN"

export interface SellerSetProvenance {
  basis: "SELLER_SET"
  price_id: string
  currency_code: string
  /** The person or stall that set it. Not a system name. */
  set_by: string
  /** What the figure references: a counter price, a quote, a price list. */
  reference: string
  recorded_by: string
  note?: string
}

export interface FxConvertedProvenance {
  basis: "FX_CONVERTED"
  price_id: string
  currency_code: string
  /** The row in ubid_fx_rate this snapshot was taken from. */
  fx_rate_id: string
  base_currency: string
  rate: number
  rate_source: string
  /** ISO date the SOURCE quoted the rate, not the date it was typed in. */
  observed_date: string
  recorded_by: string
  note?: string
}

export type PriceProvenance = SellerSetProvenance | FxConvertedProvenance

/** One observation of a rate, as published by a named source on a named date. */
export interface FxRateObservation {
  id: string
  base_currency: string
  quote_currency: string
  rate: number
  source: string
  observed_date: string
  recorded_by: string
  note?: string
}

/**
 * A peso price as the gate sees it, straight from ubid_php_price_provenance.
 * `buyer_visible` is the view's single definition of reachable-by-a-shopper;
 * nothing in this library recomputes it.
 */
export interface PhpPriceRow {
  price_id: string
  price_set_id: string
  amount: number
  price_list_id: string | null
  offer_id: string | null
  seller_id: string | null
  variant_id: string | null
  product_id: string | null
  basis: ProvenanceState
  buyer_visible: boolean
}

/** A peso price beside a same-price_set price in another currency. */
export interface CurrencyPair {
  price_id: string
  php_amount: number
  source_price_id: string
  source_currency: string
  source_amount: number
  seller_id: string | null
  category_id: string | null
  buyer_visible: boolean
  basis: ProvenanceState
  /** From the price's own provenance record, when it has one. */
  recorded_rate: number | null
  recorded_base_currency: string | null
}

/**
 * A population of peso prices sharing one quantised ratio against a source
 * amount. `scope` names the partition it was found in — the whole catalogue,
 * one seller, one category — because a ratio hidden inside one seller's
 * offers is invisible in the global set it is averaged into.
 */
export interface MultiplierFinding {
  kind: "PAIRED_CONSTANT_RATIO" | "SET_CONSTANT_RATIO"
  scope: string
  scope_id: string | null
  source_currency: string
  ratio: number
  prices: number
  /** Distinct source amounts the ratio is explained by. */
  sources: number
  /** How much of the partition the ratio explains, 0..1. */
  coverage: number
  buyer_visible_prices: number
  /**
   * Prices in the bucket whose ratio is NOT accounted for by their own
   * provenance record. An honest conversion produces a constant ratio too —
   * one rate, one date, one ratio — so a constant ratio alone is not a
   * defect. What the gate refuses is a constant ratio that no recorded rate
   * explains: the price is UNKNOWN, or it is FX_CONVERTED at a different rate
   * or from a different currency than the arithmetic shows.
   */
  unexplained_prices: number
  buyer_visible_unexplained: number
  examples: Array<{ php: number; source: number; price_id?: string }>
  description: string
}

export interface UnprovenancedFinding {
  price_id: string
  amount: number
  offer_id: string | null
  seller_id: string | null
  buyer_visible: boolean
}

export interface DetectorReport {
  probed: boolean
  php_prices: number
  buyer_visible_php_prices: number
  by_basis: Record<ProvenanceState, number>
  unprovenanced: UnprovenancedFinding[]
  multipliers: MultiplierFinding[]
  /** Provenance rows naming a price that no longer exists. Reported, never deleted. */
  orphaned_provenance: string[]
}

export interface LaunchVerdict {
  pass: boolean
  /** False when the gate could not look. A gate that could not look is NOT a pass. */
  probed: boolean
  reasons: string[]
  report: DetectorReport
}
