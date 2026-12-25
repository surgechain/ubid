import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { flagFor } from "../../../../lib/ubid-engagement/flags"
import {
  STREAK_REWARDS_MINOR,
  checkIn,
  dayKeyFor,
  streakFor,
} from "../../../../lib/ubid-engagement/checkin"
import { RewardRejected } from "../../../../lib/ubid-engagement/errors"
import type { SqlRunner } from "../../../../lib/ubid-engagement/types"

/**
 * The daily check-in streak.
 *
 * ⛔ The streak day is DERIVED by the server from the previous check-in. The
 * request body is ignored: a client-supplied day is just a request to be paid
 * day 7 every time.
 *
 * 🔑 The reward ladder is published on GET, so a buyer can see what each day
 * pays before claiming it rather than discovering it afterwards.
 */

const CHECKIN_FLAG = "checkin_streak"
const CURRENCY = "php"

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

export const GET = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const flag = await flagFor(knex, CHECKIN_FLAG)
  if (!flag.enabled) {
    return res.json({
      enabled: false, streak_day: 0, checked_in_today: false,
      rewards_minor: [], day_key: null,
    })
  }

  const customer_id = customerOf(req)
  if (!customer_id) {
    return res.status(401).json({ message: "Sign in to check in." })
  }

  const state = await streakFor(knex, customer_id)
  res.json({
    enabled: true,
    streak_day: state.streak_day,
    checked_in_today: state.checked_in_today,
    // Published so the ladder is visible before it is claimed.
    rewards_minor: [...STREAK_REWARDS_MINOR],
    currency_code: CURRENCY,
    day_key: dayKeyFor(new Date()),
  })
}

export const POST = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const flag = await flagFor(knex, CHECKIN_FLAG)
  if (!flag.enabled) {
    return res.status(404).json({ message: "Check-in is not available." })
  }

  const customer_id = customerOf(req)
  if (!customer_id) {
    return res.status(401).json({ message: "Sign in to check in." })
  }

  try {
    const result = await checkIn(knex, { customer_id, currency_code: CURRENCY })
    res.json({
      streak_day: result.streak_day,
      reward_minor: result.reward_minor,
      currency_code: CURRENCY,
      day_key: result.day_key,
      // Stated plainly, so the storefront never implies a second payment.
      already_checked_in: result.already_checked_in,
    })
  } catch (e) {
    if (e instanceof RewardRejected) {
      return res.status(409).json({ message: e.message })
    }
    throw e
  }
}
