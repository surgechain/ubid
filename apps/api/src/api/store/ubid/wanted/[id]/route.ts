import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import {
  postForCustomer, postView, responsesForBuyer, responseView, updatePostForCustomer,
} from "../../../../../lib/ubid-wanted/repo"
import { WantedRejected } from "../../../../../lib/ubid-wanted/validate"
import type { SqlRunner, UpdateWantedPostInput } from "../../../../../lib/ubid-wanted/types"

/**
 * D-1 · One of the buyer's own posts, with the responses it has attracted.
 *
 * 🔒 Another buyer's post is NOT FOUND rather than forbidden. The read is
 * scoped by `customer_id` in the query, so this route cannot even observe that
 * the id belongs to someone else — the same shape the shipping lane's
 * pickup-address route settled on, for the same reason.
 *
 * The buyer sees every response to their own post. That asymmetry is the ruling
 * recorded in the migration header: the board is a private inbox per post, not
 * an open auction between the sellers answering it.
 */

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customerId = customerOf(req)
  if (!customerId) {
    return res.status(401).json({ message: "Sign in to see your post." })
  }
  const sql = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const post = await postForCustomer(sql, customerId, req.params.id)
  if (!post) {
    return res.status(404).json({ message: "wanted post not found" })
  }
  const responses = await responsesForBuyer(sql, customerId, post.id)
  res.json({
    wanted_post: postView(post),
    wanted_responses: responses.map(responseView),
  })
}

/** POST — edit an open post. A closed post is not editable; see the repo. */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customerId = customerOf(req)
  if (!customerId) {
    return res.status(401).json({ message: "Sign in to edit your post." })
  }
  const sql = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  try {
    const updated = await updatePostForCustomer(
      sql, customerId, req.params.id, (req.body ?? {}) as UpdateWantedPostInput
    )
    if (!updated) {
      return res.status(404).json({ message: "no open wanted post of yours with that id" })
    }
    res.json({ wanted_post: postView(updated) })
  } catch (e) {
    if (e instanceof WantedRejected) {
      return res.status(400).json({ message: e.message, fields: e.fields })
    }
    throw e
  }
}
