import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { closePostForCustomer, postView } from "../../../../../../lib/ubid-wanted/repo"
import { WantedRejected } from "../../../../../../lib/ubid-wanted/validate"
import type { SqlRunner } from "../../../../../../lib/ubid-wanted/types"

/**
 * D-1 · Close a want.
 *
 * `outcome: "FULFILLED"` is kept distinct from a plain close because it is the
 * metric D-1 is judged on — the share of posts that ended in a transaction —
 * and only the buyer knows which happened. A seller cannot set either, and
 * nothing infers FULFILLED from an accepted response: an accepted response is
 * an intention, not a receipt.
 */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customerId = req.auth_context?.actor_id ?? null
  if (!customerId) {
    return res.status(401).json({ message: "Sign in to close your post." })
  }
  const sql = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const body = (req.body ?? {}) as { outcome?: unknown }
  // ⛔ Not coerced. Mapping anything that is not exactly "FULFILLED" to CLOSED
  // silently undercounts the one metric D-1 is judged on: the first UI that
  // sends "fulfilled" would report every success as a plain close.
  const outcome = body.outcome === undefined || body.outcome === null
    ? "CLOSED"
    : body.outcome
  if (outcome !== "CLOSED" && outcome !== "FULFILLED") {
    return res.status(400).json({
      message: "outcome must be CLOSED or FULFILLED", fields: ["outcome"],
    })
  }

  try {
    const closed = await closePostForCustomer(sql, customerId, req.params.id, outcome)
    if (!closed) {
      // Not found, already closed, or not theirs — the predicate does not
      // distinguish, and neither should the response.
      return res.status(404).json({ message: "no open wanted post of yours with that id" })
    }
    res.json({ wanted_post: postView(closed) })
  } catch (e) {
    if (e instanceof WantedRejected) {
      return res.status(400).json({ message: e.message, fields: e.fields })
    }
    throw e
  }
}
