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
 *
 * 🔑 `can_spin` IS DECIDED HERE, NOT IN THE BROWSER. It is false for a visitor
 * who is not signed in and false once this account has spent its spin. The
 * storefront renders it; it never derives it from the presence of a cookie,
 * because that would be the server's ruling guessed at a second time.
 *
 * 🔑 `signed_in` is reported separately so the storefront can tell "sign in to
 * spin" apart from "you have already spun". Collapsing those into one empty
 * state tells a first-time visitor the wheel is finished when it has not begun.
 */

export const WHEEL_FLAG = "welcome_wheel"
export const WELCOME_WHEEL_KEY = "welcome"

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

/** The shape the storefront's `WheelState` is written against. */
const closed = (signed_in: boolean) => ({
  enabled: false,
  server_now: new Date().toISOString(),
  wheel_key: WELCOME_WHEEL_KEY,
  odds: [],
  can_spin: false,
  spin: null,
  signed_in,
})

export const GET = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const customer_id = customerOf(req)
  const signed_in = !!customer_id

  const flag = await flagFor(knex, WHEEL_FLAG)
  if (!flag.enabled) {
    // A disabled surface answers successfully and empty, the same shape a
    // quiet one would — never an error the storefront has to special-case.
    return res.json(closed(signed_in))
  }

  let odds: Awaited<ReturnType<typeof oddsFor>> = []
  try {
    const prizes = await prizesFor(knex, WELCOME_WHEEL_KEY)
    // Refuse to publish a wheel whose odds do not total 100%. A buyer must
    // never be shown a table that does not add up.
    assertOddsPublishable(prizes)
    odds = await oddsFor(knex, WELCOME_WHEEL_KEY)
  } catch {
    return res.json(closed(signed_in))
  }

  if (!customer_id) {
    // Anonymous visitors may READ the odds — that is the point of publishing
    // them — but a spin is per account.
    return res.json({
      enabled: true,
      server_now: new Date().toISOString(),
      wheel_key: WELCOME_WHEEL_KEY,
      odds,
      can_spin: false,
      spin: null,
      signed_in: false,
    })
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
    server_now: new Date().toISOString(),
    wheel_key: WELCOME_WHEEL_KEY,
    odds,
    can_spin: !spun,
    signed_in: true,
    spin: spun
      ? {
          spin_id: String(spun.id),
          replayed: true,
          credited_minor:
            spun.credit_minor === null ? null : Number(spun.credit_minor),
          prize: {
            label: String(spun.label),
            prize_type: String(spun.prize_type),
            credit_minor:
              spun.credit_minor === null ? null : Number(spun.credit_minor),
            currency_code:
              spun.currency_code === null ? null : String(spun.currency_code),
            promotion_code: null,
          },
        }
      : null,
  })
}
