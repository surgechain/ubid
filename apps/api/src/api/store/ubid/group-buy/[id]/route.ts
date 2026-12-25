import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { flagFor } from "../../../../../lib/ubid-engagement/flags"
import {
  GROUP_BUY_FLAG,
  obligationsForTeam,
  teamView,
} from "../../../../../lib/ubid-groupbuy"
import type { SqlRunner } from "../../../../../lib/ubid-groupbuy/types"

/**
 * GET /store/ubid/group-buy/:id — one team, as it actually stands.
 *
 * ⛔ `headcount` is the count of real join rows. If one person joined, it says
 * 1. There is no minimum, no padding and no "looks busier" floor, and the field
 * is null — not 0 — when the count could not be read, because "we don't know"
 * and "nobody joined" are different sentences.
 *
 * ⛔ A team whose window has ended reports `PENDING_CLOSE` until the server has
 * recorded the outcome, and a FAILED team says FAILED and reports what the
 * asking customer is owed. A countdown is `ends_at` minus `server_now` and
 * nothing else; it never restarts.
 *
 * ⛔ Percentages: each tier carries `discount_pct` only when the
 * substantiated-discount guard backs it. A tier the guard refuses comes back
 * with `discount_pct: null` and the storefront must then render the price with
 * no percentage beside it.
 *
 * There is no PATCH, PUT or DELETE. A buyer cannot extend a window, change a
 * target, or leave a team whose headcount other buyers were already shown.
 */

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

export const GET = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const team_id = String(req.params.id ?? "").trim()
  if (!team_id) {
    return res.status(400).json({ message: "A group buy id is required." })
  }

  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const now = new Date()

  const flag = await flagFor(knex, GROUP_BUY_FLAG)
  if (!flag.enabled) {
    // Off is indistinguishable from absent, on purpose.
    return res.status(404).json({ message: "No such group buy." })
  }

  const customer_id = customerOf(req)
  const view = await teamView(knex, team_id, { customer_id, now })
  if (!view) {
    return res.status(404).json({ message: "No such group buy." })
  }

  // 💰 A failed team must say so AND say what it owes. Only this customer's own
  // obligations are returned; what anyone else is owed is none of their
  // business.
  let owed = null
  if (customer_id && (view.stored_state === "FAILED" || view.stored_state === "MET")) {
    const mine = (await obligationsForTeam(knex, team_id)).filter(
      (o) => o.customer_id === customer_id
    )
    owed = mine.map((o) => ({
      obligation_id: o.id,
      reason: o.reason,
      amount_minor: o.amount_minor,
      currency_code: o.currency_code,
      state: o.state,
      // 💰 Zero until a payment provider is connected: the entitlement is
      // recorded, the cash to satisfy it was never collected.
      payable_minor: o.payable_minor,
    }))
  }

  res.json({ enabled: true, ...view, refund_obligations: owed })
}
