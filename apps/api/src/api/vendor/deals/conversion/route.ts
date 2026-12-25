import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { sellerIdFrom } from "../../../../lib/ubid-import/seller"
import {
  DealConversionRejected,
  MAX_DEALS,
  sellerDealConversions,
  serialiseConversion,
} from "../../../../lib/ubid-calendar/conversion"
import type { SqlRunner } from "../../../../lib/ubid-calendar/types"

/**
 * GET /vendor/deals/conversion — what this seller's own deals actually did.
 *
 * 🔒 SELLER ISOLATION IS IN SQL, not in this handler. The route resolves which
 * store is calling and passes that id down; every statement behind it scopes on
 * it — the ownership link on the price list, the `offer` relation on what the
 * list prices, and the `offer` join inside the order sum itself. A caller that
 * forgot the check could not widen it, because the rows would not be found.
 * The handler's own check below is a 400 for a missing header, nothing more:
 * it is not what keeps one seller out of another's numbers.
 *
 * 🔑 `units_in_window` and `units_before_window` are `null` where there is no
 * number to show, never 0:
 *   · `read_failed: true`   — the order read threw. A seller shown "0 sold" by
 *     a broken query would conclude their deal failed.
 *   · `measurable: false`   — the window has not opened yet.
 * A surface must render nothing for a null, not a zero.
 *
 * The comparison is against the EQUAL-LENGTH stretch immediately before the
 * deal opened, and both windows are returned so the seller can see exactly what
 * was compared. No ratio is computed: a multiple off a zero baseline is not a
 * number, and two real integers divide perfectly well without uBid inventing a
 * third.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res
      .status(400)
      .json({ message: "x-seller-id header is required for vendor routes" })
  }

  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const now = new Date()
  const requested = Number(req.query.limit)
  const limit = Number.isSafeInteger(requested) && requested > 0 ? requested : undefined

  try {
    const conversions = await sellerDealConversions(knex, sellerId, { limit, now })
    res.json({
      server_now: now.toISOString(),
      max_deals: MAX_DEALS,
      basis:
        "real units from real, uncancelled orders on this seller's own offers, counted inside the elapsed part of the deal window and in the equal-length stretch immediately before it",
      deal_conversions: conversions.map(serialiseConversion),
    })
  } catch (e) {
    if (e instanceof DealConversionRejected) {
      return res.status(e.status).json({ message: e.message })
    }
    throw e
  }
}
