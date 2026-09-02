export type ImportRawRow = Record<string, string>

export interface NormalisedItem {
  external_id: string | null
  sku: string | null
  gtin: string | null
  brand: string | null
  title: string | null
  variant_title: string | null
  price: number | null
  currency_code: string | null
  quantity: number | null
  category: string | null
}

export type MatchState = "PROPOSED_MATCH" | "AMBIGUOUS" | "PROPOSED_NEW" | "INVALID"

export interface MatchCandidate {
  variant_id: string
  product_id: string
  score: number
  method: string
  evidence: Record<string, unknown>
}

export interface MatchResult {
  state: MatchState
  best: MatchCandidate | null
  candidates: MatchCandidate[]
  confidence: number
  method: string
  evidence: Record<string, unknown>
}

/** Item lifecycle. `ready` and `new_product` still require a human decision in
 *  the Golden Slice — shadow mode never publishes on confidence alone. */
export type ItemState =
  | "pending" | "ready" | "ambiguous" | "new_product"
  | "invalid" | "committed" | "skipped" | "rejected"
