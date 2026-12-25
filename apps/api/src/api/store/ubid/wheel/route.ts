import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { flagFor } from "../../../../lib/ubid-engagement/flags"
import { oddsFor, prizesFor, assertOddsPublishable } from "../../../../lib/ubid-engagement/wheel"
import type { SqlRunner } from "../../../../lib/ubid-engagement/types"

/**
 * GET /store/ubid/wheel — the published odds, before anyone spins.
 *
 * ⛔ The odds are returned UNCONDITIONALLY alongside the spin surface, because
 * hidden odds are the part of a prize wheel that is treated as deceptive. The
 * table here is derived from the same rows the resolver walks, so the wheel
 * cannot advertise one set of chances and roll against another.
 *
 * 🔑 The library deliberately does not check the feature flag — flags gate
 * SURFACES, not mechanics, so the gate belongs here on the way in.
 */

export const WHEEL_FLAG = "welcome_wheel"
export const WELCOME_WHEEL_KEY = "welcome"

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

export const GET = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const flag = await flagFor(knex, WHEEL_FLAG)

  if (!flag.enabled) {
    // A disabled surface answers successfully and empty, the same shape a
    // quiet one would — never an error the storefront has to special-case.
    return res.json({ enabled: false, odds: [], already_spun: false, prize: null })
  }

  let odds: Awaited<ReturnType<typeof oddsFor>> = []
  try {
    const prizes = await prizesFor(knex, WELCOME_WHEEL_KEY)
    // Refuse to publish a wheel whose odds do not total 100%. A buyer must
    // never be shown a table that does not add up.
    assertOddsPublishable(prizes)
    odds = await oddsFor(knex, WELCOME_WHEEL_KEY)
  } catch {
    return res.json({ enabled: false, odds: [], already_spun: false, prize: null })
  }

  const customer_id = customerOf(req)
  if (!customer_id) {
    // Anonymous visitors may READ the odds — that is the point of publishing
    // them — but a spin is per account.
    return res.json({ enabled: true, odds, already_spun: false, prize: null })
  }

  const { rows } = await knex.raw(
    `SELECT s.id, s.roll_ppm, p.label, p.prize_type, p.credit_minor, p.currency_code
       FROM ubid_engagement_spin s
       JOIN ubid_engagement_prize p ON p.id = s.prize_id
      WHERE s.customer_id = :c AND s.wheel_key = :w AND s.period_key = :p`,
    { c: customer_id, w: WELCOME_WHEEL_KEY, p: WELCOME_WHEEL_KEY }
  )
  const spun = rows[0]

  res.json({
    enabled: true,
    odds,
    already_spun: !!spun,
    prize: spun
      ? {
          label: String(spun.label),
          prize_type: String(spun.prize_type),
          credit_minor: spun.credit_minor === null ? null : Number(spun.credit_minor),
          currency_code: spun.currency_code === null ? null : String(spun.currency_code),
        }
      : null,
  })
}
