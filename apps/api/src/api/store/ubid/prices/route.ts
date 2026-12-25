import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Logger } from "@medusajs/framework/types"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { displayPriceFor, effectivePriceFor } from "../../../../lib/ubid-merchandising"

/**
 * GET /store/ubid/prices — the public price of an offer, and what may honestly
 * be said about it.
 *
 * The public counterpart to `/store/deal-check`: that route answers "what can
 * THIS buyer pay" and is buyer-scoped by design; this one answers "what does
 * any buyer see". All pricing is delegated to `ubid-merchandising` — this
 * route resolves nothing itself, so a window, a draft list, a buyer-scoped
 * list or a dearer "deal" is judged in exactly one place.
 *
 * 🔑 `was_minor`/`discount_pct` appear only when C-12 recorded history backs
 * them. There is no seller-entered "was" anywhere in this response, and
 * `unsubstantiated_reason` is logged rather than returned: it is a diagnostic
 * for us, not copy for a buyer.
 *
 * `server_now` is returned so a countdown runs on uBid's clock rather than the
 * device's — the two-clocks mistake the shipping lane already paid for.
 */

type SqlRunner = {
  raw: (
    sql: string,
    binds?: Record<string, unknown>
  ) => Promise<{ rows: Array<Record<string, unknown>> }>
}

const MAX_OFFERS = 50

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
 * Mirrors `resolveVisibleSellerIds` (packages/core/src/api/utils/sellers.ts) in
 * SQL. A product's offers are fanned out here rather than through the store
 * offers route, so the same visibility rule has to be restated — a closed or
 * unapproved seller's price must not reach a public surface through this door
 * when it cannot reach it through that one.
 */
const visibleOfferIdsForProduct = async (
  knex: SqlRunner,
  product_id: string
): Promise<string[]> => {
  const { rows } = await knex.raw(
    `SELECT o.id
       FROM offer o
       JOIN seller s ON s.id = o.seller_id AND s.deleted_at IS NULL
                    AND s.status = 'open'
                    AND (s.closed_from IS NULL OR s.closed_from > now())
                    AND (s.closed_to   IS NULL OR s.closed_to   < now())
      WHERE o.deleted_at IS NULL AND o.product_id = :p
      ORDER BY o.id ASC
      LIMIT :limit`,
    { p: product_id, limit: MAX_OFFERS }
  )
  return rows.map((r) => String(r.id))
}

/**
 * The same predicate as `visibleOfferIdsForProduct`, applied to ids the caller
 * supplied directly. Kept as one SQL shape so the two doors cannot drift: a
 * rule enforced on one entry point and not the other is not a rule.
 */
const visibleOfferIdsByIds = async (
  knex: SqlRunner,
  offer_ids: string[]
): Promise<string[]> => {
  if (!offer_ids.length) {
    return []
  }
  const { rows } = await knex.raw(
    `SELECT o.id
       FROM offer o
       JOIN seller s ON s.id = o.seller_id AND s.deleted_at IS NULL
                    AND s.status = 'open'
                    AND (s.closed_from IS NULL OR s.closed_from > now())
                    AND (s.closed_to   IS NULL OR s.closed_to   < now())
      WHERE o.deleted_at IS NULL AND o.id = ANY(:ids)
      ORDER BY o.id ASC
      LIMIT :limit`,
    { ids: offer_ids, limit: MAX_OFFERS }
  )
  return rows.map((r) => String(r.id))
}

interface PublicPrice {
  offer_id: string
  currency_code: string
  amount_minor: number
  source: "BASE" | "PROMOTION"
  price_list_id: string | null
  ends_at: string | null
  was_minor?: number
  discount_pct?: number
}

export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const logger = req.scope.resolve<Logger>(ContainerRegistrationKeys.LOGGER)

  const currency = stringParam(req.query.currency_code).toLowerCase()
  if (!currency) {
    return res.status(400).json({
      message:
        "currency_code is required — a price without a stated currency is not a price.",
    })
  }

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
  if (requestedOfferIds.length > MAX_OFFERS) {
    return res.status(400).json({
      message: `At most ${MAX_OFFERS} offer_id values per request.`,
    })
  }

  // 🔑 Both doors must apply the same visibility rule. The product_id fan-out
  // filtered on seller status while offer_id did not, so a suspended or
  // vacation-closed seller's price — and any of the 98 soft-deleted offers that
  // still carry live price rows — could be read straight out by id.
  const offerIds = productId
    ? await visibleOfferIdsForProduct(knex, productId)
    : await visibleOfferIdsByIds(knex, requestedOfferIds)

  const prices: PublicPrice[] = []
  const unpriced: string[] = []

  for (const offer_id of offerIds) {
    const effective = await effectivePriceFor(knex, offer_id, currency)
    if (!effective) {
      unpriced.push(offer_id)
      continue
    }

    const entry: PublicPrice = {
      offer_id,
      currency_code: effective.currency_code,
      amount_minor: effective.amount_minor,
      source: effective.source,
      price_list_id: effective.price_list_id,
      ends_at: effective.price_list_ends_at
        ? effective.price_list_ends_at.toISOString()
        : null,
    }

    const display = await displayPriceFor(knex, offer_id, currency)
    if (display?.unsubstantiated_reason) {
      logger.debug(
        `[ubid-merchandising] no substantiated "was" for ${offer_id} (${currency}): ${display.unsubstantiated_reason}`
      )
    }
    // The two reads are separate round trips, so a window can close between
    // them. Pairing a "was" with a price we are no longer quoting would make
    // the percentage wrong, so the strikethrough is dropped instead.
    // 🔑 A strikethrough requires an actual promotion. `substantiateDiscount`
    // takes the highest price in the window with no duration requirement, so on
    // a BASE price a seller could list at 2000, raise to 9000, drop back to
    // 2000 and have this surface advertise "was 9000, -77%" with no deal in
    // existence. Gating on PROMOTION means the "was" is only ever shown
    // alongside a price list that is actually discounting something.
    if (
      effective.source === "PROMOTION" &&
      display?.was_minor !== undefined &&
      display.discount_pct !== undefined &&
      display.now_minor === effective.amount_minor
    ) {
      entry.was_minor = display.was_minor
      entry.discount_pct = display.discount_pct
    }

    prices.push(entry)
  }

  res.json({
    currency_code: currency,
    server_now: new Date().toISOString(),
    prices,
    unpriced,
  })
}
