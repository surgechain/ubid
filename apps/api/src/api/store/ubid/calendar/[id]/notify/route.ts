import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { dealCalendarEntry } from "../../../../../../lib/ubid-calendar/calendar"
import {
  DealStartSubscriptionRejected,
  cancelDealStart,
  liveDealStartSubscription,
  subscribeDealStart,
} from "../../../../../../lib/ubid-calendar/repo"
import { DEAL_START_FLAG } from "../../../../../../lib/ubid-calendar/notify"
import { flagFor } from "../../../../../../lib/ubid-engagement/flags"
import { preferenceFor } from "../../../../../../lib/ubid-alerts/repo"
import type {
  DealStartSubscription,
  SqlRunner,
} from "../../../../../../lib/ubid-calendar/types"

/**
 * /store/ubid/calendar/:id/notify — "tell me when this deal starts".
 *
 * ⛔ NOTHING IS SENT FROM THIS ROUTE, now or later in the request. It records a
 * request, and the start is announced — if it ever genuinely happens — by a
 * separate pass that reads the deal's own `starts_at` every time it runs. A
 * deal that never starts never notifies, however long the watch sits here.
 *
 * 🔑 The route resolves WHO is asking and nothing else about the facts. The
 * phase is `dealCalendarEntry`'s, read from real rows; a client-supplied "this
 * one is upcoming" would let a buyer queue a watch on a deal that has already
 * run, whose only possible outcome is being told it has started after it ended.
 *
 * The response reports the buyer's withdrawal state back to them, because a
 * subscription taken while opted out will be evaluated for nothing — that is
 * the opt-out working, and it is better said at the door than discovered by
 * silence.
 */

const view = (sub: DealStartSubscription) => ({
  id: sub.id,
  price_list_id: sub.price_list_id,
  created_at: sub.created_at.toISOString(),
})

/** POST — start watching for one deal's start. */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customer_id = req.auth_context?.actor_id ?? null
  if (!customer_id) {
    return res
      .status(401)
      .json({ message: "Sign in to be told when this deal starts." })
  }

  const price_list_id = String(req.params.id ?? "")
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)

  const flag = await flagFor(knex, DEAL_START_FLAG)
  if (!flag.enabled) {
    // 404 rather than 403: a surface that is switched off does not exist, and a
    // watch nobody will ever act on is a promise uBid would not be keeping.
    return res.status(404).json({ message: "Deal-start alerts are not available." })
  }

  const now = new Date()
  const entry = await dealCalendarEntry(knex, price_list_id, now)

  try {
    const sub = await subscribeDealStart(knex, { customer_id, price_list_id }, entry)
    const preference = await preferenceFor(knex, customer_id)
    return res.status(201).json({
      deal_start_subscription: view(sub),
      server_now: now.toISOString(),
      // The instant that was promised, so the buyer can see what they signed up
      // for. It is the deal's own, and it is what the announcement is keyed to.
      starts_at: entry ? entry.starts_at.toISOString() : null,
      alerts_opted_out: preference.alerts_opted_out,
    })
  } catch (e) {
    if (e instanceof DealStartSubscriptionRejected) {
      // 409/404 rather than 400: nothing in the request is malformed — the
      // world is not in a state where this watch would mean anything.
      return res.status(e.status).json({ message: e.message })
    }
    throw e
  }
}

/** DELETE — stop watching. Idempotent, and scoped to the owner in SQL. */
export const DELETE = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customer_id = req.auth_context?.actor_id ?? null
  if (!customer_id) {
    return res.status(401).json({ message: "Sign in to manage your deal alerts." })
  }

  const price_list_id = String(req.params.id ?? "")
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)

  const existing = await liveDealStartSubscription(knex, customer_id, price_list_id)
  if (!existing) {
    // Already gone, or never there. Both are "you are not being told about
    // this", which is what the caller asked for.
    return res.json({ cancelled: false, price_list_id })
  }
  const cancelled = await cancelDealStart(knex, customer_id, existing.id)
  res.json({ cancelled, price_list_id })
}
