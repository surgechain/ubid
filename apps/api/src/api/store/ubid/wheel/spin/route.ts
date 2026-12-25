import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { flagFor } from "../../../../../lib/ubid-engagement/flags"
import { spin } from "../../../../../lib/ubid-engagement/wheel"
import { RewardRejected } from "../../../../../lib/ubid-engagement/errors"
import type { SqlRunner } from "../../../../../lib/ubid-engagement/types"
import { WHEEL_FLAG, WELCOME_WHEEL_KEY } from "../route"

/**
 * POST /store/ubid/wheel/spin — the server decides, the client displays.
 *
 * ⛔ The request body is ignored entirely. There is nothing a caller can send
 * that influences the outcome: the roll is generated server-side with a
 * rejection-sampled CSPRNG, and the prize is resolved from the stored odds.
 *
 * ⛔ NO PURCHASE IS REQUIRED. Nothing here reads an order, a cart or a
 * payment, and the spin table has no column to record one.
 *
 * 🔑 A replay returns the ORIGINAL prize with `already_spun: true` rather than
 * a fresh one. One spin per account per period is a unique index, so a
 * concurrent second request loses the race and reads back the first result.
 */

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

export const POST = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)

  const flag = await flagFor(knex, WHEEL_FLAG)
  if (!flag.enabled) {
    return res.status(404).json({ message: "The wheel is not available." })
  }

  const customer_id = customerOf(req)
  if (!customer_id) {
    return res.status(401).json({ message: "Sign in to spin." })
  }

  try {
    const result = await spin(knex, {
      customer_id,
      wheel_key: WELCOME_WHEEL_KEY,
      period_key: WELCOME_WHEEL_KEY,
    })
    res.json({
      already_spun: result.replayed,
      prize: {
        label: result.prize.label,
        prize_type: result.prize.prize_type,
        credit_minor: result.credited_minor,
        currency_code: result.prize.currency_code,
      },
    })
  } catch (e) {
    if (e instanceof RewardRejected) {
      // A wheel whose odds do not total 100% is refused rather than spun.
      return res.status(409).json({ message: e.message })
    }
    throw e
  }
}
