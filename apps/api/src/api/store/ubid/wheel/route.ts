import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import type { Logger } from "@medusajs/framework/types"

import { flagFor } from "../../../../lib/ubid-engagement/flags"
import {
  oddsFor,
  prizesFor,
  assertWheelUsable,
  settleRecordedSpin,
  spinFor,
} from "../../../../lib/ubid-engagement/wheel"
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
 *
 * 🔑 THE SPIN IS READ THROUGH `spinFor`, not through a join of its own. This
 * route used to run its own query against the prize table, so once a prize row
 * was edited the GET and the POST reported different amounts for the same spin.
 * One reader, one answer. `credited_minor` therefore comes from the ledger.
 */

export const WHEEL_FLAG = "welcome_wheel"
export const WELCOME_WHEEL_KEY = "welcome"

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

/**
 * How a spin already taken is reported. One definition, used by both the open
 * and the shut surface, so a customer's record cannot be described two ways.
 */
const spinPayload = (spun: Awaited<ReturnType<typeof spinFor>>) =>
  spun
    ? {
        spin_id: spun.spin_id,
        // Definitionally true on this route: GET never takes a spin, so a
        // spin reported here is always one already taken.
        replayed: true,
        // From the ledger. The prize's own credit_minor below is what the
        // prize was WORTH when it was won; this is what was actually paid.
        credited_minor: spun.credited_minor,
        prize: {
          label: spun.prize.label,
          prize_type: spun.prize.prize_type,
          credit_minor: spun.prize.credit_minor,
          currency_code: spun.prize.currency_code,
          promotion_code: spun.prize.promotion_code,
        },
      }
    : null

/**
 * The shape the storefront's `WheelState` is written against, for a wheel that
 * is off or cannot be published.
 *
 * `spin` is still filled in. A shut wheel means "you cannot spin", never "the
 * spin you already took did not happen": that credit is in the ledger under
 * the customer's name, and an operator arming a bad prize row must not erase
 * a past winner's record of what they won. The odds table is withheld, because
 * publishing odds the resolver would not honour is the thing being prevented.
 */
const closed = (
  signed_in: boolean,
  spun: Awaited<ReturnType<typeof spinFor>> = null
) => ({
  enabled: false,
  server_now: new Date().toISOString(),
  wheel_key: WELCOME_WHEEL_KEY,
  odds: [],
  can_spin: false,
  spin: spinPayload(spun),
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
    // Refuse to publish a wheel whose odds do not total 100%, or that holds a
    // prize nothing can deliver. A buyer must never be shown a table that does
    // not add up, nor a prize that pays in fiction.
    assertWheelUsable(prizes)
    odds = await oddsFor(knex, WELCOME_WHEEL_KEY)
  } catch (e) {
    // Hidden from the buyer — an unpublishable wheel shows as closed, not as a
    // broken surface — but never from the operator, who is the only person who
    // can fix it. Swallowing the reason is how a wheel stays silently dark.
    req.scope
      .resolve<Logger>(ContainerRegistrationKeys.LOGGER)
      .warn(
        `${WELCOME_WHEEL_KEY} wheel refused publication: ${
          e instanceof Error ? e.message : String(e)
        }`
      )
    // Shut, but not amnesiac: a signed-in customer still gets the spin and the
    // credit already recorded against their account.
    const spun = customer_id
      ? await spinFor(knex, customer_id, WELCOME_WHEEL_KEY, WELCOME_WHEEL_KEY)
      : null
    return res.json(closed(signed_in, spun))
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

  let spun = await spinFor(
    knex,
    customer_id,
    WELCOME_WHEEL_KEY,
    WELCOME_WHEEL_KEY
  )

  // A spin on record with nothing credited against it is an unpaid win: the
  // spin committed and the grant did not. Settle it here, because this is the
  // only page the customer comes back to and there is no job that would ever
  // catch it. `settleRecordedSpin` pays at most once and leaves a
  // nothing-prize alone.
  if (spun && spun.credited_minor === null) {
    try {
      const credited_minor = await settleRecordedSpin(knex, {
        customer_id,
        spin_id: spun.spin_id,
        prize: spun.prize,
      })
      spun = { ...spun, credited_minor }
    } catch (e) {
      // Never let a repair break the page. The buyer still sees their spin,
      // still sees no credit claimed, and the operator sees why.
      req.scope
        .resolve<Logger>(ContainerRegistrationKeys.LOGGER)
        .warn(
          `${WELCOME_WHEEL_KEY} could not settle unpaid spin ${spun.spin_id}: ${
            e instanceof Error ? e.message : String(e)
          }`
        )
    }
  }

  res.json({
    enabled: true,
    server_now: new Date().toISOString(),
    wheel_key: WELCOME_WHEEL_KEY,
    odds,
    can_spin: !spun,
    signed_in: true,
    spin: spinPayload(spun),
  })
}
