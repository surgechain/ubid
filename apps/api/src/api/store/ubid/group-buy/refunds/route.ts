import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { flagFor } from "../../../../../lib/ubid-engagement/flags"
import {
  GROUP_BUY_FLAG,
  obligationsForCustomer,
} from "../../../../../lib/ubid-groupbuy"
import type { SqlRunner } from "../../../../../lib/ubid-groupbuy/types"

/**
 * GET /store/ubid/group-buy/refunds — what this account is owed.
 *
 * 💰 A team that fails must SAY it failed and record the refund, and a buyer
 * has to be able to see it without asking support. This is that page.
 *
 * The two money figures are deliberately separate:
 *   * `amount_minor` — what the buyer is owed in principle, re-derivable from
 *     the quote and the price that ended up applying;
 *   * `payable_minor` — what could actually be moved, which is the lesser of
 *     the entitlement and what was ever collected.
 *
 * ⛔ While payments are parked, `payable_minor` is 0 on every row because
 * nothing was ever captured, and `state` is OWED or NOT_COLLECTABLE rather
 * than DISCHARGED. That is reported as it is. Showing "refunded" over a refund
 * that never happened would be the one unrecoverable lie in this feature.
 */

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

export const GET = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const customer_id = customerOf(req)
  if (!customer_id) {
    return res.status(401).json({ message: "Sign in to see your refunds." })
  }

  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const now = new Date()

  const flag = await flagFor(knex, GROUP_BUY_FLAG)
  if (!flag.enabled) {
    return res.json({
      enabled: false,
      server_now: now.toISOString(),
      refunds: [],
      total_owed_minor: 0,
      total_payable_minor: 0,
    })
  }

  const owed = await obligationsForCustomer(knex, customer_id)

  res.json({
    enabled: true,
    server_now: now.toISOString(),
    refunds: owed.map((o) => ({
      obligation_id: o.id,
      team_id: o.team_id,
      reason: o.reason,
      currency_code: o.currency_code,
      quoted_minor: o.quoted_minor,
      settled_price_minor: o.settled_price_minor,
      amount_minor: o.amount_minor,
      payable_minor: o.payable_minor,
      state: o.state,
      created_at: o.created_at.toISOString(),
      discharged_at: o.discharged_at ? o.discharged_at.toISOString() : null,
    })),
    total_owed_minor: owed
      .filter((o) => o.state === "OWED")
      .reduce((s, o) => s + o.amount_minor, 0),
    total_payable_minor: owed
      .filter((o) => o.state === "OWED")
      .reduce((s, o) => s + o.payable_minor, 0),
  })
}
