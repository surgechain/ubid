/**
 * Phase 3 · shapes for the trending and best-deals shelves.
 *
 * ⛔ THE DESIGN RULE THIS MODULE EXISTS FOR: every number below is counted from
 * `ubid_engagement_event` rows and real orders inside a real window. There is
 * no seeded popularity, no pinned slot, no jitter and no "minimum believable"
 * padding anywhere in this module. A shelf with nothing real to show returns
 * nothing — see `EMPTY_SHELF`.
 */

export type SqlRunner = {
  raw: (
    sql: string,
    binds?: Record<string, unknown>
  ) => Promise<{ rows: Array<Record<string, unknown>> }>
}

export type ShelfKind = "trending" | "best_deals"

/**
 * The weights a score is built from.
 *
 * Integers, and published with the shelf. A float weight would make the score
 * unreproducible from the counts beside it, and a weight the caller cannot see
 * makes the ranking an assertion rather than an audit trail.
 */
export interface TrendingWeights {
  view: number
  add_to_cart: number
  unit_sold: number
}

/**
 * Why an item is on the shelf — the whole point of the response.
 *
 * Every field is a count of rows that exist. `score` is exactly
 * `views_24h * view + adds_to_cart_24h * add_to_cart + units_sold_24h * unit_sold`,
 * so a caller holding this object can recompute the ranking and disagree with
 * it. That is deliberate: a ranking nobody can check is a ranking nobody should
 * trust.
 */
export interface TrendingSignal {
  /**
   * PRODUCT_VIEW events in the window.
   *
   * 🔑 Product-grain. A view event names the product page, so two offers of the
   * same product carry the same real view count — the number is true for both,
   * and it is NOT multiplied into a bigger total. `grain` says which it is so a
   * surface never labels a product's views as an offer's.
   */
  views_24h: number
  /** ADD_TO_CART events in the window, at whichever grain they were recorded. */
  adds_to_cart_24h: number
  /** Units of this offer on real, non-deleted orders inside the window. */
  units_sold_24h: number
  /** Distinct real orders inside the window. */
  orders_24h: number
  /** Which grain the view and add counts were attributed at. */
  grain: "offer" | "product" | "mixed"
  weights: TrendingWeights
  score: number
}

/** A substantiated discount, as `ubid-price-history` established it. */
export interface DiscountSignal {
  was_minor: number
  now_minor: number
  /**
   * Only ever set by `substantiateDiscount`. An item whose discount could not
   * be substantiated never reaches a shelf at all, so this is never null here
   * and no surface can render a percentage uBid cannot back.
   */
  discount_pct: number
  currency_code: string
}

export interface ShelfItem {
  offer_id: string
  product_id: string | null
  variant_id: string | null
  /** Real activity, always present. */
  signal: TrendingSignal
  /** Present only on the best-deals shelf, and only when substantiated. */
  discount?: DiscountSignal
}

export interface Shelf {
  kind: ShelfKind
  /** Inclusive lower bound of the activity window. */
  window_start: string
  /** Exclusive upper bound — the server's clock, never the device's. */
  window_end: string
  weights: TrendingWeights
  items: ShelfItem[]
  /**
   * True only when real activity was dropped to fit `limit`.
   *
   * It is never true for an empty shelf: nothing was withheld, there was
   * nothing there.
   */
  truncated: boolean
  /**
   * Why the shelf is empty, when it is. For logs and for a human reading the
   * response — not for a storefront to substitute copy for.
   */
  empty_reason?: string
}

/** How far back a shelf looks. The plan's window, stated once. */
export const WINDOW_HOURS = 24

/** Published defaults; a flag's config may override any of them. */
export const DEFAULT_WEIGHTS: TrendingWeights = {
  view: 1,
  add_to_cart: 5,
  unit_sold: 20,
}

/** The most items a shelf will ever return. */
export const DEFAULT_LIMIT = 12

/**
 * The honest empty shelf.
 *
 * ⛔ This is the state a catalogue with little traffic is SUPPOSED to reach.
 * Nothing in this module may turn it into a populated one by padding, seeding
 * or lowering a bar until something qualifies.
 */
export const emptyShelf = (
  kind: ShelfKind,
  window_start: Date,
  window_end: Date,
  weights: TrendingWeights,
  empty_reason: string
): Shelf => ({
  kind,
  window_start: window_start.toISOString(),
  window_end: window_end.toISOString(),
  weights,
  items: [],
  truncated: false,
  empty_reason,
})
