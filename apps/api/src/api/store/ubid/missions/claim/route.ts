import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { MissionRejected } from "../../../../../lib/ubid-missions/errors"
import { claimMission } from "../../../../../lib/ubid-missions/claim"
import type { ClaimResult, SqlRunner } from "../../../../../lib/ubid-missions/types"

/**
 * POST /store/ubid/missions/claim — claim one mission's reward.
 *
 * The body carries a mission key and nothing else. There is deliberately no
 * progress, no count, no amount and no idempotency key in it: the server counts
 * the evidence, the server decides the amount, and the key is derived from
 * (customer, mission, period) so a replayed POST collides instead of paying
 * twice. A client that retries this endpoint ten times is paid once.
 *
 * The refusals map to status codes a storefront can act on:
 *   404 the feature is off, or the mission is not in the catalogue
 *   409 the mission is not finished yet, or its evidence cannot be read
 *   429 today's cap is spent — try again tomorrow, not again now
 */

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

const STATUS: Record<NonNullable<ClaimResult["refusal"]>, number> = {
  FEATURE_OFF: 404,
  UNKNOWN_MISSION: 404,
  INCOMPLETE: 409,
  PROGRESS_UNAVAILABLE: 409,
  DAILY_CAP_REACHED: 429,
}

const MESSAGE: Record<NonNullable<ClaimResult["refusal"]>, string> = {
  FEATURE_OFF: "There is nothing to claim.",
  UNKNOWN_MISSION: "There is nothing to claim.",
  INCOMPLETE: "That mission is not finished yet.",
  PROGRESS_UNAVAILABLE: "We could not check that mission just now.",
  DAILY_CAP_REACHED: "You have reached today's reward limit. More tomorrow.",
}

export const POST = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const customer_id = customerOf(req)
  if (!customer_id) {
    return res.status(401).json({ message: "Sign in to claim a reward." })
  }

  const body = (req.body ?? {}) as { mission_key?: unknown }
  const mission_key =
    typeof body.mission_key === "string" ? body.mission_key.trim() : ""
  if (!mission_key) {
    return res.status(400).json({ message: "mission_key is required." })
  }

  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)

  let result: ClaimResult
  try {
    result = await claimMission(knex, { customer_id, mission_key })
  } catch (e) {
    if (e instanceof MissionRejected) {
      return res.status(400).json({ message: e.message })
    }
    throw e
  }

  if (result.refusal) {
    return res.status(STATUS[result.refusal]).json({
      message: MESSAGE[result.refusal],
      refusal: result.refusal,
      mission_key: result.mission_key,
      progress_count: result.progress_count,
      target_count: result.target_count,
    })
  }

  res.json({
    mission_key: result.mission_key,
    period_key: result.period_key,
    // A replay reports what it was: the original payment, not a new one.
    granted: result.granted,
    already_claimed: result.replayed,
    reward_minor: result.reward_minor,
    currency_code: result.currency_code,
  })
}
