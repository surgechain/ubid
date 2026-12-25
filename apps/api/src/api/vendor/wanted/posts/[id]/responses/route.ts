import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Logger } from "@medusajs/framework/types"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { sellerIdFrom } from "../../../../../../lib/ubid-import/seller"
import {
  createResponse, myResponseToPost, openPostForSeller, responseView, WantedConflict,
} from "../../../../../../lib/ubid-wanted/repo"
import {
  describeIntent, intentForNewResponse,
} from "../../../../../../lib/ubid-wanted/notify"
import { WantedRejected } from "../../../../../../lib/ubid-wanted/validate"
import type {
  CreateWantedResponseInput, SqlRunner,
} from "../../../../../../lib/ubid-wanted/types"

/**
 * D-1 · A seller's response to one post.
 *
 * 🔒 GET returns THIS seller's response and nothing else. The plural in the
 * path is the resource name, not a promise of the whole thread: the scoped
 * query cannot return a competitor's row, so there is no field here that a
 * future renderer could decide to show.
 */

export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  }
  const sql = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const post = await openPostForSeller(sql, sellerId, req.params.id)
  if (!post) {
    return res.status(404).json({ message: "no open wanted post with that id" })
  }
  const mine = await myResponseToPost(sql, sellerId, post.id)
  res.json({
    wanted_post: post,
    // Singular, and nullable. Naming it `your_response` rather than `responses`
    // states the rule in the payload itself.
    your_response: mine ? responseView(mine) : null,
  })
}

export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  }
  const sql = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const logger = req.scope.resolve<Logger>(ContainerRegistrationKeys.LOGGER)

  try {
    const response = await createResponse(
      sql, sellerId, req.params.id, (req.body ?? {}) as CreateWantedResponseInput
    )
    if (!response) {
      // The INSERT itself carries `status = 'OPEN'`, so a closed or missing post
      // writes no row. One answer for both: a closed post is not answerable and
      // a seller has no business distinguishing it from one that never existed.
      return res.status(404).json({ message: "no open wanted post with that id" })
    }

    // 🔌 F-18 seam. The buyer asked for this by posting, so a response is the
    // one notification on this board with an unambiguous recipient and implied
    // consent — and it is STILL not sent: the channel, the template and the
    // frequency cap do not exist. See lib/ubid-wanted/notify.ts.
    const { rows } = await sql.raw<{ id: string; customer_id: string; title: string }>(
      `SELECT id, customer_id, title FROM ubid_wanted_post WHERE id = :p`,
      { p: response.post_id }
    )
    if (rows[0]) {
      logger.debug(describeIntent(intentForNewResponse(rows[0], response)))
    }

    res.status(201).json({ wanted_response: responseView(response) })
  } catch (e) {
    if (e instanceof WantedConflict) {
      return res.status(409).json({ message: e.message })
    }
    if (e instanceof WantedRejected) {
      return res.status(400).json({ message: e.message, fields: e.fields })
    }
    throw e
  }
}
