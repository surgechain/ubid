import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { dealCalendarEntry } from "../../../../../lib/ubid-calendar/calendar"
import { dealStartSubscriptionsForCustomer } from "../../../../../lib/ubid-calendar/repo"
import { preferenceFor } from "../../../../../lib/ubid-alerts/repo"
import type { SqlRunner } from "../../../../../lib/ubid-calendar/types"

/**
 * GET /store/ubid/calendar/subscriptions — the deals this buyer is waiting on.
 *
 * Each watch is returned with the deal's CURRENT calendar entry, re-read now
 * rather than copied when the buyer subscribed. That is the honest answer: a
 * seller can move or cancel a window, and a buyer looking at "you'll be told
 * when this starts" deserves to see the start time as it stands today — or
 * `entry: null` where the deal is no longer something uBid can announce.
 *
 * `alerts_opted_out` is reported because a withdrawn buyer's watches are
 * evaluated for nothing. Saying so here is better than silence they would have
 * to infer.
 */
export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customer_id = req.auth_context?.actor_id ?? null
  if (!customer_id) {
    return res.status(401).json({ message: "Sign in to see the deals you are waiting on." })
  }

  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const now = new Date()

  const subs = await dealStartSubscriptionsForCustomer(knex, customer_id)
  const preference = await preferenceFor(knex, customer_id)

  const deal_start_subscriptions = []
  for (const sub of subs) {
    const entry = await dealCalendarEntry(knex, sub.price_list_id, now)
    deal_start_subscriptions.push({
      id: sub.id,
      price_list_id: sub.price_list_id,
      created_at: sub.created_at.toISOString(),
      // The deal as it stands, not as it was promised. Null means there is no
      // scheduled deal here any more.
      entry: entry
        ? {
            starts_at: entry.starts_at.toISOString(),
            ends_at: entry.ends_at.toISOString(),
            phase: entry.phase,
            starts_in_ms: entry.starts_in_ms,
            ends_in_ms: entry.ends_in_ms,
          }
        : null,
    })
  }

  res.json({
    server_now: now.toISOString(),
    deal_start_subscriptions,
    count: deal_start_subscriptions.length,
    alerts_opted_out: preference.alerts_opted_out,
  })
}
