import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import {
  createPost, listPostsForCustomer, postView, WantedConflict,
} from "../../../../lib/ubid-wanted/repo"
import { WantedRejected } from "../../../../lib/ubid-wanted/validate"
import type {
  CreateWantedPostInput, SqlRunner, WantedPostStatus,
} from "../../../../lib/ubid-wanted/types"

/**
 * D-1 · /store/ubid/wanted — the buyer's own demand posts.
 *
 * The storefront has advertised /wanted as a ComingSoon page; this is the door
 * behind it. The route is deliberately thin: it resolves who is asking, hands
 * the body to `ubid-wanted`, and renders what comes back. Every ownership and
 * money rule lives in the library and in the schema, so a second caller cannot
 * reach the board through a laxer path.
 */

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

const STATUSES: WantedPostStatus[] = ["OPEN", "CLOSED", "FULFILLED", "REMOVED"]

const statusFilter = (value: unknown): WantedPostStatus | null => {
  if (typeof value !== "string") {
    return null
  }
  const upper = value.trim().toUpperCase() as WantedPostStatus
  return STATUSES.includes(upper) ? upper : null
}

/** GET — "my wants". Scoped to the signed-in customer in SQL, not here. */
export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customerId = customerOf(req)
  if (!customerId) {
    return res.status(401).json({ message: "Sign in to see what you have posted." })
  }
  const sql = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const limit = Number(req.query.limit)
  const posts = await listPostsForCustomer(sql, customerId, {
    status: statusFilter(req.query.status),
    limit: Number.isFinite(limit) ? limit : undefined,
  })
  res.json({ wanted_posts: posts.map(postView), count: posts.length })
}

/** POST — post a want. */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customerId = customerOf(req)
  if (!customerId) {
    return res.status(401).json({ message: "Sign in to post what you are looking for." })
  }
  const sql = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  try {
    const post = await createPost(sql, customerId, (req.body ?? {}) as CreateWantedPostInput)
    // 🔌 F-18 seam: nothing is notified here. `intentsForNewPost` returns an
    // empty list on purpose — the seller audience for a new post is undefined
    // and the consent model (D-6) does not exist. See lib/ubid-wanted/notify.ts.
    res.status(201).json({ wanted_post: postView(post) })
  } catch (e) {
    if (e instanceof WantedConflict) {
      // Over the open-post cap. 409 rather than 400: nothing in the body is
      // wrong, and the buyer can fix it by closing a want they no longer have.
      return res.status(409).json({ message: e.message })
    }
    if (e instanceof WantedRejected) {
      // Naming the fields matters for the same reason it does on a pickup
      // address: a buyer told only "invalid" retypes the form and guesses.
      return res.status(400).json({ message: e.message, fields: e.fields })
    }
    throw e
  }
}
