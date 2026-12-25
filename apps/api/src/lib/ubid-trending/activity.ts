/**
 * Real 24h activity, counted from rows that exist.
 *
 * Two sources, both real:
 *   * `ubid_engagement_event` — PRODUCT_VIEW and ADD_TO_CART, written by the
 *     Phase 0 recorder. Nothing else in this file writes to it or seeds it.
 *   * real orders — the same join `ubid-engagement/scarcity.ts#soldSince`
 *     makes, aggregated once for every candidate instead of once per offer.
 *     The unit tests assert the two agree, so there are not two truths.
 *
 * ⛔ There is no fallback source here. If both reads come back empty the
 * candidate set is empty and the shelf above is empty. That is the answer.
 */

import type { SqlRunner } from "./types"

/** A ref an event can name. Anything else is unattributable and is ignored. */
type RefGrain = "offer" | "product" | "variant"

const GRAINS: RefGrain[] = ["offer", "product", "variant"]

const isGrain = (v: unknown): v is RefGrain =>
  typeof v === "string" && (GRAINS as string[]).includes(v)

export interface EventCount {
  ref_type: RefGrain
  ref_id: string
  views: number
  adds: number
}

/**
 * PRODUCT_VIEW and ADD_TO_CART counts per ref, inside the window.
 *
 * The window is half-open — `>= since` and `< until` — so an event is counted
 * by exactly one window and a row landing on the boundary is never counted
 * twice or dropped by both.
 *
 * 🔑 `ref_type` is filtered to the three grains this module can actually
 * attribute. An event whose ref is something else is left out rather than
 * guessed at: a guessed attribution is a fabricated count wearing a real
 * column's name.
 */
export const eventCountsSince = async (
  knex: SqlRunner,
  since: Date,
  until: Date,
  cap: number
): Promise<EventCount[]> => {
  const { rows } = await knex.raw(
    `SELECT ref_type, ref_id,
            count(*) FILTER (WHERE type = 'PRODUCT_VIEW')::int AS views,
            count(*) FILTER (WHERE type = 'ADD_TO_CART')::int  AS adds
       FROM ubid_engagement_event
      WHERE type IN ('PRODUCT_VIEW','ADD_TO_CART')
        AND occurred_at >= :since
        AND occurred_at <  :until
        AND ref_id IS NOT NULL
        AND ref_type = ANY(:grains)
      GROUP BY ref_type, ref_id
      ORDER BY count(*) FILTER (WHERE type = 'ADD_TO_CART') DESC,
               count(*) FILTER (WHERE type = 'PRODUCT_VIEW') DESC,
               ref_id ASC
      LIMIT :cap`,
    { since, until, grains: GRAINS, cap }
  )
  return rows
    .filter((r) => isGrain(r.ref_type))
    .map((r) => ({
      ref_type: r.ref_type as RefGrain,
      ref_id: String(r.ref_id),
      views: Number(r.views ?? 0),
      adds: Number(r.adds ?? 0),
    }))
}

export interface SaleCount {
  offer_id: string
  units: number
  orders: number
}

/**
 * Units and orders per offer inside the window, from real orders.
 *
 * Deliberately the same predicate as `soldSince`: the link row and the order
 * must both be live, and the order's `created_at` must fall in the window. A
 * sale is counted here if and only if that function would count it, which is
 * what keeps the shelf's "N sold" and a product card's "N sold" the same
 * number.
 */
export const salesSince = async (
  knex: SqlRunner,
  since: Date,
  until: Date,
  cap: number
): Promise<SaleCount[]> => {
  const { rows } = await knex.raw(
    // 🚨 The same join was wrong in ubid-engagement/scarcity.ts and threw on
    // every call: quantity and the order link live on `order_item`, and the
    // link column is `order_line_item_id`. Two copies of one query is how the
    // shelf and the badge came to disagree — a test asserts they now match.
    `SELECT link.offer_id AS offer_id,
            COALESCE(sum(oi.quantity), 0)::bigint AS units,
            count(DISTINCT o.id)::int             AS orders
       FROM order_order_line_item_offer_offer link
       JOIN order_item oi ON oi.item_id = link.order_line_item_id
       JOIN "order" o ON o.id = oi.order_id
                     AND o.version = oi.version
                     AND o.deleted_at IS NULL
                     AND o.canceled_at IS NULL
      WHERE link.deleted_at IS NULL
        AND o.created_at >= :since
        AND o.created_at <  :until
      GROUP BY link.offer_id
      ORDER BY sum(oi.quantity) DESC, link.offer_id ASC
      LIMIT :cap`,
    { since, until, cap }
  )
  return rows.map((r) => ({
    offer_id: String(r.offer_id),
    units: Number(r.units ?? 0),
    orders: Number(r.orders ?? 0),
  }))
}

export interface OfferIdentity {
  offer_id: string
  product_id: string | null
  variant_id: string | null
}

/**
 * The offers the collected refs point at.
 *
 * A product-grain ref fans out to that product's offers. This does NOT inflate
 * anything: each of those offers carries the product's real view count, and the
 * counts are never summed across offers into a larger total. `grain` on the
 * signal records that the number belongs to the product, so no surface can
 * present it as "this seller's offer was viewed N times".
 *
 * Visibility is NOT applied here — it belongs to the one predicate in
 * `ubid-merchandising/visible-offers.ts` and is applied by the ranker.
 */
export const offersForRefs = async (
  knex: SqlRunner,
  refs: { offers: string[]; products: string[]; variants: string[] },
  cap: number
): Promise<OfferIdentity[]> => {
  if (!refs.offers.length && !refs.products.length && !refs.variants.length) {
    return []
  }
  const { rows } = await knex.raw(
    `SELECT o.id, o.product_id, o.variant_id
       FROM offer o
      WHERE o.deleted_at IS NULL
        AND (o.id = ANY(:offers)
          OR o.product_id = ANY(:products)
          OR o.variant_id = ANY(:variants))
      ORDER BY o.id ASC
      LIMIT :cap`,
    {
      offers: refs.offers,
      products: refs.products,
      variants: refs.variants,
      cap,
    }
  )
  return rows.map((r) => ({
    offer_id: String(r.id),
    product_id: r.product_id ? String(r.product_id) : null,
    variant_id: r.variant_id ? String(r.variant_id) : null,
  }))
}
