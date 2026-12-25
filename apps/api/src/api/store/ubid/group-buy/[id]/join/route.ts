import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { GroupBuyRejected, joinTeam } from "../../../../../../lib/ubid-groupbuy"
import type {
  JoinResult,
  SqlRunner,
} from "../../../../../../lib/ubid-groupbuy/types"

/**
 * POST /store/ubid/group-buy/:id/join — take a seat on a team.
 *
 * ⛔ The body is ignored entirely. There is no price, no quantity, no
 * headcount and no "now" a caller could send: the seat price is set by a
 * database trigger from the tier table and the real count, the window is judged
 * against the database clock, and one join is one seat. The only inputs are the
 * team in the path and the authenticated customer.
 *
 * 🔑 Idempotent per (customer, team) by a unique index. Ten retries add one
 * member; `already_member: true` says which calls did nothing.
 *
 * 💰 Nothing is charged. Payments are parked, so a join records a seat and the
 * CEILING price promised to that buyer, and `collected_minor` stays zero. When
 * a provider is connected, this is where an authorisation or capture attaches —
 * and a join that could not be paid for must then fail to be created at all,
 * rather than becoming a member with no money behind it.
 *
 * Refusals map to codes a storefront can act on:
 *   404 the feature is off, or there is no such team
 *   409 the window has ended, has not started, or the team already closed
 *   422 the team has no tier price for this headcount (a misconfigured deal)
 */

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

const STATUS: Record<NonNullable<JoinResult["refusal"]>, number> = {
  FEATURE_OFF: 404,
  UNKNOWN_TEAM: 404,
  WINDOW_ENDED: 409,
  NOT_STARTED: 409,
  TEAM_CLOSED: 409,
  NO_TIER_PRICE: 422,
}

const MESSAGE: Record<NonNullable<JoinResult["refusal"]>, string> = {
  FEATURE_OFF: "No such group buy.",
  UNKNOWN_TEAM: "No such group buy.",
  // Said plainly. A deal that has ended has ended; it is not "starting again
  // soon" and the countdown does not come back.
  WINDOW_ENDED: "This group buy has ended.",
  NOT_STARTED: "This group buy has not started yet.",
  TEAM_CLOSED: "This group buy is already closed.",
  NO_TIER_PRICE: "This group buy is not priced correctly and cannot be joined.",
}

export const POST = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const customer_id = customerOf(req)
  if (!customer_id) {
    return res.status(401).json({ message: "Sign in to join a group buy." })
  }

  const team_id = String(req.params.id ?? "").trim()
  if (!team_id) {
    return res.status(400).json({ message: "A group buy id is required." })
  }

  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)

  let result: JoinResult
  try {
    result = await joinTeam(knex, { team_id, customer_id })
  } catch (e) {
    if (e instanceof GroupBuyRejected) {
      return res.status(400).json({ message: e.message })
    }
    throw e
  }

  if (result.refusal) {
    return res.status(STATUS[result.refusal]).json({
      message: MESSAGE[result.refusal],
      refusal: result.refusal,
      team_id: result.team_id,
    })
  }

  res.json({
    team_id: result.team_id,
    join_id: result.join_id,
    joined: result.joined,
    already_member: result.already_member,
    // ⛔ The real count, after this call. Never padded.
    headcount: result.headcount,
    needed: result.needed,
    // The MOST this buyer can pay. The price that actually applies is decided
    // by the headcount at close, and can only be lower than this.
    quoted_minor: result.quoted_minor,
    server_now: new Date().toISOString(),
  })
}
