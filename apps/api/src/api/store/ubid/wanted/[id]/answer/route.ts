import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Logger } from "@medusajs/framework/types"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import {
  answerResponseForBuyer, postForCustomer, responseView,
} from "../../../../../../lib/ubid-wanted/repo"
import {
  describeIntent, intentForAnsweredResponse,
} from "../../../../../../lib/ubid-wanted/notify"
import { WantedRejected } from "../../../../../../lib/ubid-wanted/validate"
import type { SqlRunner } from "../../../../../../lib/ubid-wanted/types"

/**
 * D-1 · The buyer answers one seller's response.
 *
 * Addressed through the POST id rather than as a sibling of it so the route
 * tree has no static/dynamic ambiguity, and so the ownership predicate has the
 * post in scope: `answerResponseForBuyer` joins through
 * `ubid_wanted_post.customer_id`, which is what stops a buyer answering a
 * response addressed to someone else.
 */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customerId = req.auth_context?.actor_id ?? null
  if (!customerId) {
    return res.status(401).json({ message: "Sign in to answer a response." })
  }
  const sql = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const logger = req.scope.resolve<Logger>(ContainerRegistrationKeys.LOGGER)

  const body = (req.body ?? {}) as { response_id?: string; answer?: string }
  const responseId = typeof body.response_id === "string" ? body.response_id.trim() : ""
  if (!responseId) {
    return res.status(400).json({ message: "response_id is required", fields: ["response_id"] })
  }
  if (body.answer !== "ACCEPTED" && body.answer !== "DECLINED") {
    return res
      .status(400)
      .json({ message: "answer must be ACCEPTED or DECLINED", fields: ["answer"] })
  }

  const post = await postForCustomer(sql, customerId, req.params.id)
  if (!post) {
    return res.status(404).json({ message: "wanted post not found" })
  }

  try {
    const answered = await answerResponseForBuyer(
      sql, customerId, post.id, responseId, body.answer
    )
    if (!answered) {
      return res.status(404).json({ message: "no live response of yours with that id" })
    }
    // 🔌 F-18 seam. The intent names exactly one seller — the one whose response
    // was answered — and carries no other seller's figures. ⛔ Logged, never
    // sent: see lib/ubid-wanted/notify.ts for the three decisions still open.
    logger.debug(describeIntent(intentForAnsweredResponse(post, answered)))
    res.json({ wanted_response: responseView(answered) })
  } catch (e) {
    if (e instanceof WantedRejected) {
      return res.status(400).json({ message: e.message, fields: e.fields })
    }
    throw e
  }
}
