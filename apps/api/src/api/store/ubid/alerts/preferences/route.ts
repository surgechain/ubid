import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { preferenceFor, setOptOut } from "../../../../../lib/ubid-alerts/repo"
import type { SqlRunner } from "../../../../../lib/ubid-alerts/types"

/**
 * /store/ubid/alerts/preferences — the opt-out, and the only door to it.
 *
 * 🚨 ADR-011 §F-43: this build has NO consent artefact. This endpoint does not
 * create one. It records WITHDRAWAL — a single boolean per customer, with the
 * instant it was set — because the plan requires reminders to respect an
 * opt-out and there was nothing to respect. ⛔ The lawful-basis, notice-version
 * and per-message-class rulings ADR-011 asks the owner for are still owed and
 * are not answered by this column.
 *
 * Withdrawal is as easy as the grant, which RA 10173's IRR requires: one POST,
 * no confirmation step, effective on the very next pass because
 * `claimDueAlerts` checks it before it evaluates anything.
 */
export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customer_id = req.auth_context?.actor_id ?? null
  if (!customer_id) {
    return res.status(401).json({ message: "Sign in to see your alert preferences." })
  }
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const preference = await preferenceFor(knex, customer_id)
  res.json({
    alerts_opted_out: preference.alerts_opted_out,
    opted_out_at: preference.opted_out_at ? preference.opted_out_at.toISOString() : null,
  })
}

export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customer_id = req.auth_context?.actor_id ?? null
  if (!customer_id) {
    return res.status(401).json({ message: "Sign in to change your alert preferences." })
  }
  const body = (req.body ?? {}) as Record<string, unknown>
  if (typeof body.alerts_opted_out !== "boolean") {
    // Only an explicit boolean. A missing or coerced value deciding whether a
    // buyer hears from uBid is exactly the ambiguity consent cannot have.
    return res.status(400).json({
      message: "alerts_opted_out must be true or false.",
      fields: ["alerts_opted_out"],
    })
  }

  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const preference = await setOptOut(knex, customer_id, body.alerts_opted_out)
  res.json({
    alerts_opted_out: preference.alerts_opted_out,
    opted_out_at: preference.opted_out_at ? preference.opted_out_at.toISOString() : null,
  })
}
