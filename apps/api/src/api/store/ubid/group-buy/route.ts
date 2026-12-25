import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { configInt, flagFor } from "../../../../lib/ubid-engagement/flags"
import {
  GROUP_BUY_FLAG,
  openTeamsForOffer,
  teamView,
} from "../../../../lib/ubid-groupbuy"
import type { SqlRunner } from "../../../../lib/ubid-groupbuy/types"

/**
 * GET /store/ubid/group-buy?offer_id=… — the teams still forming for an offer.
 *
 * ⛔ There is no POST here and there is no close endpoint ANYWHERE under this
 * path. A team is closed by `closeDueTeams`, server-side, from the stored
 * window — a client holding a team id has no way to end a deal early or to keep
 * a finished one alive. The only thing a client can do to a team is join it.
 *
 * Every figure in the response is read at request time from real rows:
 * `headcount` is a count of joins, `ends_at` is the stored instant, and
 * `server_now` is uBid's clock so a storefront counts down on ours rather than
 * on the device's.
 *
 * 🔑 The flag being off returns the same empty, successful shape as an offer
 * with no teams. A switched-off surface must be indistinguishable from a quiet
 * one.
 */

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

export const GET = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const offer_id =
    typeof req.query?.offer_id === "string" ? req.query.offer_id.trim() : ""
  if (!offer_id) {
    return res.status(400).json({ message: "offer_id is required." })
  }

  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const now = new Date()
  const flag = await flagFor(knex, GROUP_BUY_FLAG)

  if (!flag.enabled) {
    return res.json({
      enabled: false,
      server_now: now.toISOString(),
      offer_id,
      teams: [],
    })
  }

  const customer_id = customerOf(req)
  const teams = await openTeamsForOffer(
    knex,
    offer_id,
    configInt(flag, "max_teams", 24),
    now
  )

  const views = []
  for (const t of teams) {
    const view = await teamView(knex, t.id, { customer_id, now })
    if (view) views.push(view)
  }

  res.json({
    enabled: true,
    server_now: now.toISOString(),
    offer_id,
    teams: views,
  })
}
