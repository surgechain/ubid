import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Logger } from "@medusajs/framework/types"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { rewardCostFor } from "../../../../../lib/ubid-analytics/reward-cost"
import type { SqlRunner } from "../../../../../lib/ubid-analytics/types"
import { resolveWindow } from "../../../../../lib/ubid-analytics/window"

/**
 * GET /admin/ubid/analytics/reward-cost — credits granted per order earned.
 *
 * ⛔ OPERATOR ONLY. This is the reward budget: what the wheel, the streak and
 * the missions cost per order. It is uBid's commercial data and never a
 * buyer's, so there is no store counterpart to this route.
 *
 * Integer centavos throughout, per currency, with a quotient and a remainder
 * instead of an average — see `reward-cost.ts` for why a float here cannot be
 * reconciled against the ledger that has to balance.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const logger = req.scope.resolve<Logger>(ContainerRegistrationKeys.LOGGER)

  const window = resolveWindow((req.query ?? {}) as Record<string, unknown>)
  if (!window.ok) {
    return res.status(400).json({ message: window.message })
  }

  try {
    const report = await rewardCostFor(knex, {
      since: window.since,
      until: window.until,
    })
    return res.json({ server_now: new Date().toISOString(), ...report })
  } catch (e) {
    logger.error(
      `[ubid-analytics] reward cost read failed: ${e instanceof Error ? e.message : String(e)}`
    )
    return res.status(500).json({
      message:
        "The reward cost could not be read. No figures are returned, because a cost of nothing and an unknown cost are different answers.",
    })
  }
}
