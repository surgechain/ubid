import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import {
  COUNTDOWN_FLAG,
  dealCountdown,
  serialiseCountdown,
} from "../../deals"
import { flagFor } from "../../../../../../lib/ubid-engagement/flags"
import type { SqlRunner } from "../../../../../../lib/ubid-engagement/types"

/**
 * GET /store/ubid/deals/:id/countdown — one deal's countdown, for a product or
 * deal page.
 *
 * `:id` is the `price_list.id`. The response carries the deal's own `ends_at`
 * and an explicit `ended`, decided by the server, so an expired deal renders
 * "deal ended" rather than a negative timer. `server_now` is the instant
 * `remaining_ms` was measured against: a client with a skewed clock should
 * count down from that, never from `Date.now()`.
 *
 * There is deliberately nothing in this response a client could use to restart
 * a timer — no duration, no "resets at", no start-of-countdown. Asked twice,
 * it returns the same `ends_at`.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const now = new Date()
  const id = String(req.params.id ?? "")

  const flag = await flagFor(knex, COUNTDOWN_FLAG)
  if (!flag.enabled) {
    return res.json({
      enabled: false,
      server_now: now.toISOString(),
      countdown: null,
    })
  }

  const countdown = await dealCountdown(knex, id, now)
  if (!countdown) {
    return res.status(404).json({
      message: "No public deal countdown for this price list.",
    })
  }

  res.json({
    enabled: true,
    server_now: now.toISOString(),
    countdown: serialiseCountdown(countdown),
  })
}
