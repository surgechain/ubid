import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { cancelSubscription } from "../../../../../lib/ubid-alerts/repo"
import type { SqlRunner } from "../../../../../lib/ubid-alerts/types"

/**
 * DELETE /store/ubid/alerts/:id — stop watching.
 *
 * Ownership is enforced inside the UPDATE's WHERE clause, not here, so a
 * guessed id cannot cancel someone else's watch and the 404 below does not
 * distinguish "not yours" from "not a watch" — which is the same answer a
 * stranger should get either way.
 */
export const DELETE = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customer_id = req.auth_context?.actor_id ?? null
  if (!customer_id) {
    return res.status(401).json({ message: "Sign in to manage your alerts." })
  }
  const id = typeof req.params.id === "string" ? req.params.id.trim() : ""
  if (!id) {
    return res.status(400).json({ message: "An alert id is required." })
  }

  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const cancelled = await cancelSubscription(knex, customer_id, id)
  if (!cancelled) {
    return res.status(404).json({ message: "No such alert." })
  }
  res.json({ id, object: "ubid_alert_subscription", deleted: true })
}
