import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { sellerIdFrom } from "../../../lib/ubid-import/seller"
import {
  createFlashDeal,
  FlashDealRejected,
  listFlashDeals,
  type FlashDealInput,
} from "../../../lib/ubid-merchandising/flash-deals"

/**
 * C-9 · the seller's flash-deal surface.
 *
 * A thin, opinionated route over the price-list mechanic the read layer
 * already understands — not a replacement for Mercur's generic seller
 * price-list API, which keeps working for ordinary price lists. Everything
 * this route adds is refusal: the generic validator makes the window nullish,
 * the status optional, accepts `rules`, and never looks at the offer's base
 * price (packages/core/src/api/vendor/price-lists/validators.ts:67).
 *
 * The route itself decides nothing. Ownership, the window, the currency and
 * the discount are all judged in `lib/ubid-merchandising/flash-deals`, in SQL,
 * so a second caller cannot reach a different answer.
 */

type SqlRunner = {
  raw: (
    sql: string,
    binds?: Record<string, unknown>
  ) => Promise<{ rows: Array<Record<string, unknown>> }>
}

const refused = (res: MedusaResponse, e: unknown) => {
  if (e instanceof FlashDealRejected) {
    return res.status(e.status).json({ message: e.message })
  }
  throw e
}

/** GET /vendor/flash-deals — the seller's own deals, live or finished. */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res
      .status(400)
      .json({ message: "x-seller-id header is required for vendor routes" })
  }
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const offerId = typeof req.query.offer_id === "string" ? req.query.offer_id.trim() : ""
  const deals = await listFlashDeals(knex, sellerId, {
    offer_id: offerId || undefined,
  })
  res.json({ server_now: new Date().toISOString(), flash_deals: deals })
}

/** POST /vendor/flash-deals — publish a time-boxed price on the seller's own offer. */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res
      .status(400)
      .json({ message: "x-seller-id header is required for vendor routes" })
  }
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  try {
    const deal = await createFlashDeal(knex, sellerId, (req.body ?? {}) as FlashDealInput)
    res.status(201).json({ flash_deal: deal })
  } catch (e) {
    refused(res, e)
  }
}
