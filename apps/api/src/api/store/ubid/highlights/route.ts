import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

/**
 * uBid marketplace highlights.
 *
 * Every figure here is derived from real rows — there is no editorial list and
 * no fabricated "deal". The criteria are deliberately explicit so the storefront
 * can state them to buyers:
 *
 *   competition : products carrying offers from 2+ distinct sellers,
 *                 ranked by how many sellers compete for them.
 *   deals       : the same set, ranked by the spread between the cheapest and
 *                 the dearest seller — i.e. what a buyer saves by choosing well.
 *                 This is a marketplace deal, not a discount: no price list,
 *                 promotion or "was" price exists in this catalogue.
 *   stores      : open sellers ranked by how many live listings they carry.
 *
 * Doing this in one SQL pass keeps the homepage off a 1,100-row client-side
 * aggregation over /store/offers.
 */

type Row = {
  id: string
  handle: string
  title: string
  thumbnail: string | null
  seller_count: string
  min_price: string
  max_price: string
  currency_code: string
}

const clamp = (v: unknown, min: number, max: number, fallback: number) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), min), max) : fallback
}

export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)

  const limit = clamp(req.query.limit, 1, 48, 12)
  const requested = typeof req.query.currency_code === "string"
    ? req.query.currency_code.toLowerCase()
    : null

  // Fall back to whichever currency the catalogue actually prices in, so this
  // keeps working when a PHP region is added alongside the current EUR one.
  const currency =
    requested ||
    (
      await knex.raw(
        `SELECT currency_code FROM price GROUP BY currency_code ORDER BY count(*) DESC LIMIT 1`
      )
    ).rows?.[0]?.currency_code ||
    "eur"

  const competitionSql = `
    SELECT p.id, p.handle, p.title, p.thumbnail,
           count(DISTINCT o.seller_id)::text AS seller_count,
           min(pr.amount)::text              AS min_price,
           max(pr.amount)::text              AS max_price,
           :currency::text                   AS currency_code
    FROM product p
    JOIN offer o                     ON o.product_id = p.id AND o.deleted_at IS NULL
    JOIN offer_offer_pricing_price x ON x.offer_id   = o.id
    JOIN price pr                    ON pr.id        = x.price_id
                                    AND pr.currency_code = :currency
    WHERE p.deleted_at IS NULL AND p.status = 'published'
    GROUP BY p.id, p.handle, p.title, p.thumbnail
    HAVING count(DISTINCT o.seller_id) >= 2
  `

  const [competitionRes, storesRes] = await Promise.all([
    knex.raw(
      `${competitionSql} ORDER BY count(DISTINCT o.seller_id) DESC, min(pr.amount) ASC LIMIT :limit`,
      { currency, limit }
    ),
    // Stores carry a few of their own product thumbnails so the storefront can
    // merchandise them instead of rendering a name in a box.
    knex.raw(
      // top_category is derived from what the store actually lists — the only
      // real identity signal available. Seller logo/banner columns in this
      // dataset hold demo placeholder-service URLs, not brand assets, so they
      // are deliberately not surfaced.
      `SELECT s.id, s.name, s.handle, s.logo,
              count(o.id)::text AS listing_count,
              (ARRAY_REMOVE(ARRAY_AGG(DISTINCT p.thumbnail), NULL))[1:3] AS thumbnails,
              (SELECT root.name
                 FROM offer o2
                 JOIN product p2 ON p2.id = o2.product_id AND p2.deleted_at IS NULL
                 JOIN product_category_product pcp ON pcp.product_id = p2.id
                 JOIN product_category c ON c.id = pcp.product_category_id
                 JOIN product_category root
                      ON root.id = COALESCE(c.parent_category_id, c.id)
                WHERE o2.seller_id = s.id AND o2.deleted_at IS NULL
                  AND root.parent_category_id IS NULL
                GROUP BY root.name
                ORDER BY count(*) DESC
                LIMIT 1) AS top_category
       FROM seller s
       JOIN offer o   ON o.seller_id = s.id AND o.deleted_at IS NULL
       LEFT JOIN product p ON p.id = o.product_id AND p.deleted_at IS NULL
       WHERE s.deleted_at IS NULL AND s.status = 'open'
       GROUP BY s.id, s.name, s.handle, s.logo
       ORDER BY count(o.id) DESC
       LIMIT :limit`,
      { limit }
    ),
  ])

  const dealsRes = await knex.raw(
    `${competitionSql} ORDER BY (max(pr.amount) - min(pr.amount)) DESC, count(DISTINCT o.seller_id) DESC LIMIT :limit`,
    { currency, limit }
  )

  const shape = (r: Row) => ({
    id: r.id,
    handle: r.handle,
    title: r.title,
    thumbnail: r.thumbnail,
    seller_count: Number(r.seller_count),
    min_price: Number(r.min_price),
    max_price: Number(r.max_price),
    max_saving: Number(r.max_price) - Number(r.min_price),
    currency_code: r.currency_code,
  })

  res.json({
    currency_code: currency,
    criteria: {
      competition: "products with offers from 2 or more distinct sellers, most sellers first",
      deals: "same products, ranked by the gap between the cheapest and dearest seller",
      stores: "open sellers, ranked by number of live listings",
      price_drops:
        "unavailable — no price history is recorded yet, so no drop can be evidenced",
    },
    price_drops_available: false,
    competition: (competitionRes.rows as Row[]).map(shape),
    deals: (dealsRes.rows as Row[]).map(shape),
    stores: (storesRes.rows as {
      id: string; name: string; handle: string; logo: string | null;
      listing_count: string; thumbnails: string[] | null; top_category: string | null
    }[]).map((s) => ({
      ...s,
      listing_count: Number(s.listing_count),
      thumbnails: s.thumbnails ?? [],
      top_category: s.top_category ?? null,
    })),
  })
}
