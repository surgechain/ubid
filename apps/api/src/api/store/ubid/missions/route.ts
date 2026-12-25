import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { configInt, flagFor } from "../../../../lib/ubid-engagement/flags"
import {
  DEFAULT_DAILY_CAP_MINOR,
  MISSIONS_FLAG,
  dailyCapState,
} from "../../../../lib/ubid-missions/claim"
import { missionCatalog } from "../../../../lib/ubid-missions/catalog"
import { missionProgressFor } from "../../../../lib/ubid-missions/progress"
import type { SqlRunner } from "../../../../lib/ubid-missions/types"

/**
 * GET /store/ubid/missions — this account's missions, with real progress.
 *
 * ⛔ The client only displays. Every number in this response is counted by the
 * server from real rows at request time: there is no field here a storefront
 * can send back, and `claimable` is the server's decision, not a hint. A
 * storefront that renders its own progress bar from its own click counter will
 * disagree with this endpoint, and this endpoint is the one that pays.
 *
 * 🔑 The flag being off returns the same empty, successful shape as an account
 * with nothing to do: `enabled: false` and no missions. A disabled surface must
 * be indistinguishable from a quiet one.
 */

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

/** The currency the day's cap is denominated in: the catalogue's own. */
const currencyOf = (codes: string[]): string => codes[0] ?? "php"

export const GET = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const customer_id = customerOf(req)
  if (!customer_id) {
    // Missions are per account by construction — progress is counted against a
    // customer id, and an anonymous visitor has none to count against.
    return res.status(401).json({ message: "Sign in to see your missions." })
  }

  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const now = new Date()

  const flag = await flagFor(knex, MISSIONS_FLAG)
  if (!flag.enabled) {
    return res.json({
      enabled: false,
      server_now: now.toISOString(),
      missions: [],
      daily_cap: null,
    })
  }

  const catalog = await missionCatalog(knex)
  const currency_code = currencyOf(catalog.map((m) => m.currency_code))
  const cap = await dailyCapState(knex, {
    customer_id,
    currency_code,
    at: now,
    flag,
  })
  const missions = await missionProgressFor(knex, {
    customer_id,
    at: now,
    remaining_minor: cap.remaining_minor,
  })

  res.json({
    enabled: true,
    // The storefront counts down and caches on uBid's clock, not the device's.
    server_now: now.toISOString(),
    daily_cap: {
      ...cap,
      configured_minor: configInt(flag, "daily_cap_minor", DEFAULT_DAILY_CAP_MINOR),
    },
    missions: missions.map((m) => ({
      key: m.key,
      title: m.title,
      period: m.period,
      period_key: m.period_key,
      target_count: m.target_count,
      progress_count: m.progress_count,
      complete: m.complete,
      claimed: m.claimed,
      claimable: m.claimable,
      reward_minor: m.reward_minor,
      currency_code: m.currency_code,
    })),
  })
}
