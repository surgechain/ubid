/**
 * Which offers a public price surface may speak for.
 *
 * Mirrors `resolveVisibleSellerIds` (packages/core/src/api/utils/sellers.ts) in
 * SQL. A product's offers are fanned out here rather than through the store
 * offers route, so the same visibility rule has to be restated — a closed or
 * unapproved seller's price must not reach a public surface through this door
 * when it cannot reach it through that one.
 *
 * It lives beside the pricing module rather than inside the route so that the
 * rule, and the page boundary below, are testable without booting Medusa.
 */

type SqlRunner = {
  raw: (
    sql: string,
    binds?: Record<string, unknown>
  ) => Promise<{ rows: Array<Record<string, unknown>> }>
}

/** The most offers one response will speak for. */
export const MAX_OFFERS = 50

/**
 * The seller predicate, written once. A rule enforced on one entry point and
 * not the other is not a rule, so both queries below share this text.
 */
const VISIBLE_SELLER = `
  JOIN seller s ON s.id = o.seller_id AND s.deleted_at IS NULL
               AND s.status = 'open'
               AND (s.closed_from IS NULL OR s.closed_from > now())
               AND (s.closed_to   IS NULL OR s.closed_to   < now())`

export interface OfferPage {
  ids: string[]
  /** There is at least one more visible offer after this page. */
  has_more: boolean
  /** Pass back as `after` to continue. Null when the page is the whole list. */
  next_cursor: string | null
}

/**
 * One page of a product's visible offers, keyed on `offer.id`.
 *
 * 🔑 This used to be a bare `LIMIT 50` and nothing else: a product with more
 * offers than that was answered with a confident, complete-looking response
 * that was quietly missing some of them — and a live product already carries
 * 48. Raising the cap would have moved the cliff rather than removed it, so the
 * boundary is stated instead. One row beyond the page is fetched purely to
 * learn whether a next page exists; it is never returned.
 *
 * Keyset rather than OFFSET: the cursor is an id, so an offer added or removed
 * mid-walk cannot make the next page skip or repeat one.
 */
export const visibleOfferIdsForProduct = async (
  knex: SqlRunner,
  product_id: string,
  after?: string | null
): Promise<OfferPage> => {
  const { rows } = await knex.raw(
    `SELECT o.id
       FROM offer o ${VISIBLE_SELLER}
      WHERE o.deleted_at IS NULL AND o.product_id = :p
        AND (:after::text IS NULL OR o.id > :after)
      ORDER BY o.id ASC
      LIMIT :limit`,
    { p: product_id, after: after || null, limit: MAX_OFFERS + 1 }
  )
  const all = rows.map((r) => String(r.id))
  const ids = all.slice(0, MAX_OFFERS)
  const has_more = all.length > MAX_OFFERS
  return {
    ids,
    has_more,
    next_cursor: has_more ? ids[ids.length - 1] : null,
  }
}

/**
 * The same predicate applied to ids the caller supplied directly.
 *
 * No page boundary is needed here: the route refuses more than `MAX_OFFERS`
 * ids outright, so this path cannot silently drop one. Ids that do not survive
 * the predicate are simply absent — the caller is told they are unpriced
 * rather than why, so this is not an oracle for which sellers are suspended.
 */
export const visibleOfferIdsByIds = async (
  knex: SqlRunner,
  offer_ids: string[]
): Promise<string[]> => {
  if (!offer_ids.length) {
    return []
  }
  const { rows } = await knex.raw(
    `SELECT o.id
       FROM offer o ${VISIBLE_SELLER}
      WHERE o.deleted_at IS NULL AND o.id = ANY(:ids)
      ORDER BY o.id ASC
      LIMIT :limit`,
    { ids: offer_ids, limit: MAX_OFFERS }
  )
  return rows.map((r) => String(r.id))
}
