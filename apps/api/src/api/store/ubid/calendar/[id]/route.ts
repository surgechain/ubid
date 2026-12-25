import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import {
  CALENDAR_FLAG,
  dealCalendarEntry,
  serialiseEntry,
} from "../../../../../lib/ubid-calendar/calendar"
import { flagFor } from "../../../../../lib/ubid-engagement/flags"
import type { SqlRunner } from "../../../../../lib/ubid-calendar/types"

/**
 * GET /store/ubid/calendar/:id — one deal's calendar entry.
 *
 * `:id` is the `price_list.id`, the same identifier the countdown route takes.
 * The response carries the deal's own `starts_at` and `ends_at` and an explicit
 * `phase`, so a product page can render "starts Tuesday 9am", "ends in…" or
 * "deal ended" from the server's verdict rather than its own clock.
 *
 * 🔑 An ENDED deal returns 200 with `phase: "ENDED"`, not a 404 — a storefront
 * handed a 404 papers over it with a fresh countdown. 404 is reserved for
 * "there is no scheduled deal here at all": no such list, deleted, missing
 * either instant, buyer-scoped, unpublished, or a seller nobody can buy from.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const now = new Date()
  const id = String(req.params.id ?? "")

  const flag = await flagFor(knex, CALENDAR_FLAG)
  if (!flag.enabled) {
    return res.json({
      enabled: false,
      server_now: now.toISOString(),
      entry: null,
    })
  }

  const entry = await dealCalendarEntry(knex, id, now)
  if (!entry) {
    return res.status(404).json({
      message: "No scheduled deal for this price list.",
    })
  }

  res.json({
    enabled: true,
    server_now: now.toISOString(),
    entry: serialiseEntry(entry),
  })
}
