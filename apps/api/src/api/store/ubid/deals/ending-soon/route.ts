import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import {
  dealsEndingSoon,
  serialiseEntry,
  shelfSettings,
} from "../deals"
import type { SqlRunner } from "../../../../../lib/ubid-engagement/types"

/**
 * GET /store/ubid/deals/ending-soon — the "deals ending soon" shelf.
 *
 * Active deals whose real `price_list.ends_at` falls inside the configured
 * window, soonest first. An ended deal, a deal that has not started and a
 * draft list are all absent, and every entry has been put to the public price
 * reader: a deal whose price a buyer would not actually be given does not
 * appear on a shelf advertising it.
 *
 * `server_now` is returned so a device with a skewed clock renders the
 * remaining time against uBid's instant rather than its own. `remaining_ms` is
 * computed from that same instant, which is why the two are returned together.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const now = new Date()

  const currency_code =
    typeof req.query.currency_code === "string"
      ? req.query.currency_code.trim().toLowerCase()
      : ""
  if (!currency_code) {
    return res.status(400).json({
      message:
        "currency_code is required — a shelf that quotes a price may not guess its currency.",
    })
  }

  const settings = await shelfSettings(knex)
  if (!settings.enabled) {
    return res.json({
      enabled: false,
      server_now: now.toISOString(),
      currency_code,
      window_hours: settings.window_hours,
      deals: [],
    })
  }

  const deals = await dealsEndingSoon(knex, {
    currency_code,
    window_hours: settings.window_hours,
    limit: settings.limit,
    now,
  })

  res.json({
    enabled: true,
    server_now: now.toISOString(),
    currency_code,
    window_hours: settings.window_hours,
    criteria:
      "active deals whose own ends_at falls within window_hours of server_now, soonest first, limited to those the public price reader honours",
    deals: deals.map(serialiseEntry),
  })
}
