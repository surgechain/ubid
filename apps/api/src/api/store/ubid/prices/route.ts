import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Logger } from "@medusajs/framework/types"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { displayPriceFor, effectivePriceFor } from "../../../../lib/ubid-merchandising"
import {
  MAX_OFFERS,
  visibleOfferIdsByIds,
  visibleOfferIdsForProduct,
} from "../../../../lib/ubid-merchandising/visible-offers"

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
 *
 * A `product_id` fan-out is paged: at most `MAX_OFFERS` offers per response,
 * with `truncated` and a `next_cursor` to pass back as `after`. A silent cap
 * would under-report a popular product's offers as confidently as a complete
 * answer, which is the one thing a price surface may not do.
 */

type SqlRunner = {
  raw: (
    sql: string,
    binds?: Record<string, unknown>
  ) => Promise<{ rows: Array<Record<string, unknown>> }>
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

  // 🔑 Both doors apply the same visibility rule. The product_id fan-out
  // filtered on seller status while offer_id did not, so a suspended or
  // vacation-closed seller's price — and any of the 98 soft-deleted offers that
  // still carry live price rows — could be read straight out by id.
  //
  // 🔑 The product fan-out was also capped at 50 with no indication, and a live
  // product already carries 48 offers. The page boundary is stated now instead:
  // `next_cursor` is the id to resume from, and its presence is the caller's
  // proof the list is partial. The offer_id door needs no cursor — more than
  // MAX_OFFERS ids is a 400 above, so it cannot silently drop one.
  const page = productId
    ? await visibleOfferIdsForProduct(knex, productId, stringParam(req.query.after))
    : {
        ids: await visibleOfferIdsByIds(knex, requestedOfferIds),
        has_more: false,
        next_cursor: null,
      }
  const offerIds = page.ids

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

    // The effective price is handed in rather than resolved a second time:
    // the pair below then describes exactly the amount this entry quotes.
    const display = await displayPriceFor(knex, offer_id, currency, { effective })
    if (display?.unsubstantiated_reason) {
      logger.debug(
        `[ubid-merchandising] no substantiated "was" for ${offer_id} (${currency}): ${display.unsubstantiated_reason}`
      )
    }
    // `display` is now computed FROM `effective`, so the amounts agree by
    // construction; the equality is kept as a cheap guard in case a future
    // caller stops threading the price through and the race returns.
    // 🔑 A strikethrough requires an actual promotion. `substantiateDiscount`
    // now draws the reference from the LOWEST observed price above the current
    // one, so a raise-then-drop spike can no longer become a "was"; gating on
    // PROMOTION on top of that keeps the strikethrough tied to a price list
    // that is actually discounting something.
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
    truncated: page.has_more,
    next_cursor: page.has_more ? offerIds[offerIds.length - 1] : null,
  })
}
