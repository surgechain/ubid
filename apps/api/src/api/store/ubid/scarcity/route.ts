import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Logger } from "@medusajs/framework/types"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { scarcityBadgesFor } from "../../../../lib/ubid-engagement/badges"
import type { ScarcityBadges } from "../../../../lib/ubid-engagement/badges"
import { flagFor } from "../../../../lib/ubid-engagement/flags"
import type { SqlRunner } from "../../../../lib/ubid-engagement/types"
import {
  MAX_OFFERS,
  visibleOfferIdsByIds,
  visibleOfferIdsForProduct,
} from "../../../../lib/ubid-merchandising/visible-offers"
import type { OfferPage } from "../../../../lib/ubid-merchandising/visible-offers"

/**
 * GET /store/ubid/scarcity — what a surface may say about how scarce an offer is.
 *
 * The scarcity counterpart to `/store/ubid/prices`, and deliberately its twin:
 * the same two doors (`offer_id` batch or `product_id` fan-out), the same
 * visibility rule drawn from the same helper, the same stated page boundary.
 *
 * ⛔ THE DESIGN RULE: every number returned here is read from real inventory,
 * real orders and real carts at request time. This route resolves no scarcity
 * of its own — `scarcityBadgesFor` in `ubid-engagement/badges.ts` owns both the
 * reads and the policy, so the thresholds and minimums are not restated here
 * and cannot drift from the single place that holds them. There is no stored
 * counter, no floor, no multiplier and no padding on any path.
 *
 * 🔑 `null` is not 0. An offer whose stock cannot be established comes back
 * with `low_stock: null`, which a surface must render as nothing. "Only 0 left"
 * on a page that is still selling the item is a lie of a different shape, and a
 * failed read treated as plenty is the same lie inverted.
 *
 * 🔑 The server decides what may be shown. A client handed raw counts would be
 * a second place for the rules to live, and the one that drifts — so only the
 * badges that passed the policy cross this boundary. An absent field means the
 * surface says nothing, not that the client should pick a fallback.
 *
 * Fail closed throughout: a flag that cannot be read is off, an offer list that
 * cannot be resolved yields no badges, and a scarcity read that throws yields
 * nulls. Every one of those answers is "show nothing", never a wrong number.
 */

const NONE: ScarcityBadges = { low_stock: null, sold_24h: null, carts_now: null }

interface OfferScarcity extends ScarcityBadges {
  offer_id: string
  /** The variant the badge belongs beside. Null only if the offer just vanished. */
  variant_id: string | null
}

const offerIdsFrom = (value: unknown): string[] => {
  const given = Array.isArray(value) ? value : [value]
  const ids = given
    .filter((v): v is string => typeof v === "string")
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter((v) => v.length > 0)
  return Array.from(new Set(ids))
}

const stringParam = (value: unknown): string =>
  typeof value === "string" ? value.trim() : ""

/**
 * The variant each offer speaks for, in one read.
 *
 * The engine takes a variant id only to label the signal it builds; the badges
 * themselves are per-offer. So an offer whose variant cannot be resolved still
 * gets its real badges — losing the label costs a storefront a cache key, while
 * dropping the offer would cost a buyer a true number for no safety gained.
 */
const variantIdsFor = async (
  knex: SqlRunner,
  offer_ids: string[]
): Promise<Map<string, string>> => {
  const map = new Map<string, string>()
  if (!offer_ids.length) {
    return map
  }
  const { rows } = await knex.raw(
    `SELECT id, variant_id FROM offer
      WHERE id = ANY(:ids) AND deleted_at IS NULL`,
    { ids: offer_ids }
  )
  for (const row of rows) {
    if (row.variant_id) {
      map.set(String(row.id), String(row.variant_id))
    }
  }
  return map
}

export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const logger = req.scope.resolve<Logger>(ContainerRegistrationKeys.LOGGER)

  const requestedOfferIds = offerIdsFrom(req.query.offer_id)
  const productId = stringParam(req.query.product_id)

  if (requestedOfferIds.length && productId) {
    return res
      .status(400)
      .json({ message: "Ask by offer_id or by product_id, not both." })
  }
  if (!requestedOfferIds.length && !productId) {
    return res
      .status(400)
      .json({ message: "offer_id or product_id is required." })
  }
  // 🔑 Refused rather than trimmed. Answering 50 of 80 ids with no sign the
  // other 30 were dropped is the silent-cap mistake the prices route already
  // paid for: the response looks complete, and a card that should carry
  // "only 2 left" simply never gets one. The product door below has a cursor
  // because the caller cannot know the count in advance; a caller that typed
  // its own 80 ids can split them.
  if (requestedOfferIds.length > MAX_OFFERS) {
    return res.status(400).json({
      message: `At most ${MAX_OFFERS} offer_id values per request.`,
    })
  }

  const now = new Date()
  const empty = {
    server_now: now.toISOString(),
    badges: [] as OfferScarcity[],
    truncated: false,
    next_cursor: null,
  }

  // Flags off means no UI and no query. The gate is read here, before any
  // offer, inventory, order or cart table is touched, so a switched-off
  // feature costs two primary-key lookups and nothing else. `scarcityBadgesFor`
  // re-reads the same two flags per offer to resolve its thresholds; that
  // second read is deliberate, because the alternative is restating
  // `threshold`, `min_sold_24h` and `min_carts` in this file and keeping two
  // copies of a policy honest by hand.
  const [lowStock, social] = await Promise.all([
    flagFor(knex, "low_stock_badge"),
    flagFor(knex, "social_proof"),
  ])
  if (!lowStock.enabled && !social.enabled) {
    return res.json(empty)
  }

  // 🔑 One visibility rule, drawn from the helper the prices route uses, not a
  // second one written here. A suspended or vacation-closed seller's stock is
  // exactly as unspeakable on this surface as their price, and a rule enforced
  // on one entry point and not another is not a rule. The product fan-out is
  // keyset-paged by the helper; `next_cursor` is the caller's proof the list
  // is partial.
  let page: OfferPage
  try {
    page = productId
      ? await visibleOfferIdsForProduct(
          knex,
          productId,
          stringParam(req.query.after)
        )
      : {
          ids: await visibleOfferIdsByIds(knex, requestedOfferIds),
          has_more: false,
          next_cursor: null,
        }
  } catch (e) {
    // No badge beats a badge for an offer we could not establish is visible.
    logger.error(
      `[ubid-engagement] scarcity could not resolve visible offers: ${e instanceof Error ? e.message : String(e)}`
    )
    return res.json(empty)
  }

  let variants: Map<string, string>
  try {
    variants = await variantIdsFor(knex, page.ids)
  } catch (e) {
    logger.debug(
      `[ubid-engagement] scarcity could not resolve variants: ${e instanceof Error ? e.message : String(e)}`
    )
    variants = new Map<string, string>()
  }

  const badges: OfferScarcity[] = []
  for (const offer_id of page.ids) {
    const variant_id = variants.get(offer_id) ?? null
    let shown: ScarcityBadges = { ...NONE }
    try {
      shown = await scarcityBadgesFor(knex, offer_id, variant_id ?? "", now)
    } catch (e) {
      logger.debug(
        `[ubid-engagement] scarcity read failed for ${offer_id}: ${e instanceof Error ? e.message : String(e)}`
      )
    }
    badges.push({ offer_id, variant_id, ...shown })
  }

  res.json({
    // The surface runs countdowns and caches on uBid's clock, not the device's.
    server_now: now.toISOString(),
    badges,
    truncated: page.has_more,
    next_cursor: page.next_cursor,
  })
}
