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
 * 🔑 A replay returns the ORIGINAL prize with `replayed: true` rather than
 * a fresh one. One spin per account per period is a unique index, so a
 * concurrent second request loses the race and reads back the first result.
 * A replay also RE-ATTEMPTS the grant, which is the only repair path for a
 * spin whose credit never landed — see `settleSpin` in the wheel library.
 *
 * 🔑 `credited_minor` is the ledger's amount for this spin, not the prize
 * table's. `prize.credit_minor` is what the prize was worth when it was won,
 * taken from the spin's own odds snapshot. When the two disagree the buyer is
 * being told the truth about both, which is the point.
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
    // The shape the storefront's `SpinOutcome` is written against. `replayed`
    // is reported rather than hidden: a buyer who refreshes must be told this
    // is the same prize, not shown a fresh reveal implying a second spin.
    res.json({
      spin_id: result.spin_id,
      replayed: result.replayed,
      credited_minor: result.credited_minor,
      prize: {
        label: result.prize.label,
        prize_type: result.prize.prize_type,
        credit_minor: result.prize.credit_minor,
        currency_code: result.prize.currency_code,
        // Reported as stored rather than hardcoded null. A COUPON prize — the
        // only shape that could carry one — cannot reach this line: the wheel
        // refuses to spin at all while nothing can issue a coupon code.
        promotion_code: result.prize.promotion_code,
      },
    })
  } catch (e) {
    if (e instanceof RewardRejected) {
      // A wheel whose odds do not total 100%, or that holds a prize nothing can
      // deliver, is refused rather than spun. The message names which.
      return res.status(409).json({ message: e.message })
    }
    throw e
  }
}
