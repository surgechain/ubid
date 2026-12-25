import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { stockForOffer } from "../../../../lib/ubid-engagement/scarcity"
import { flagFor } from "../../../../lib/ubid-engagement/flags"
import { effectivePriceFor } from "../../../../lib/ubid-merchandising"
import { visibleOfferIdsByIds } from "../../../../lib/ubid-merchandising/visible-offers"
import {
  AlertSubscriptionRejected,
  preferenceFor,
  subscribeBackInStock,
  subscribePriceDrop,
  subscriptionsForCustomer,
} from "../../../../lib/ubid-alerts/repo"
import { BACK_IN_STOCK_FLAG, PRICE_DROP_FLAG } from "../../../../lib/ubid-alerts/run"
import type { AlertSubscription, AlertType, SqlRunner } from "../../../../lib/ubid-alerts/types"

/**
 * /store/ubid/alerts — "tell me when this changes".
 *
 * 🔑 The route resolves WHO is asking and nothing else about the facts. The
 * price a drop will be measured against and the stock level that makes an
 * offer watchable are read here from real rows and never accepted from the
 * body: a client-supplied "I subscribed at ₱2,000" would let a buyer
 * manufacture their own price drop, and a client-supplied "it is out of stock"
 * would make the first evaluation fire for a restock that never happened.
 *
 * The flags gate the door as well as the send. A buyer cannot queue a watch for
 * an alert class the marketplace has not switched on, because a subscription
 * nobody will ever act on is a promise uBid is not keeping.
 */

const stringParam = (value: unknown): string =>
  typeof value === "string" ? value.trim() : ""

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

const view = (sub: AlertSubscription) => ({
  id: sub.id,
  alert_type: sub.alert_type,
  offer_id: sub.offer_id,
  variant_id: sub.variant_id,
  currency_code: sub.currency_code,
  // Shown back so a buyer can see what their watch is anchored to. It is the
  // server's number, which is the point.
  subscribed_price_minor: sub.subscribed_price_minor,
  stock_state: sub.stock_state,
  created_at: sub.created_at.toISOString(),
})

/** GET — my watches, and whether I have opted out of being told about them. */
export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customer_id = customerOf(req)
  if (!customer_id) {
    return res.status(401).json({ message: "Sign in to see what you are watching." })
  }
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const [subscriptions, preference] = await Promise.all([
    subscriptionsForCustomer(knex, customer_id),
    preferenceFor(knex, customer_id),
  ])
  res.json({
    alert_subscriptions: subscriptions.map(view),
    count: subscriptions.length,
    alerts_opted_out: preference.alerts_opted_out,
  })
}

/** POST — start watching one offer, for one kind of change. */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customer_id = customerOf(req)
  if (!customer_id) {
    return res.status(401).json({ message: "Sign in to be told when this changes." })
  }

  const body = (req.body ?? {}) as Record<string, unknown>
  const alert_type = stringParam(body.alert_type).toUpperCase() as AlertType
  const offer_id = stringParam(body.offer_id)
  const currency_code = stringParam(body.currency_code).toLowerCase()
  const variant_id = stringParam(body.variant_id) || null

  if (alert_type !== "PRICE_DROP" && alert_type !== "BACK_IN_STOCK") {
    return res.status(400).json({
      message: "alert_type must be PRICE_DROP or BACK_IN_STOCK.",
      fields: ["alert_type"],
    })
  }
  if (!offer_id) {
    return res.status(400).json({ message: "offer_id is required.", fields: ["offer_id"] })
  }
  if (currency_code.length !== 3) {
    return res.status(400).json({
      message: "currency_code is required, as a three-letter code.",
      fields: ["currency_code"],
    })
  }

  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)

  const flag = await flagFor(
    knex,
    alert_type === "PRICE_DROP" ? PRICE_DROP_FLAG : BACK_IN_STOCK_FLAG
  )
  if (!flag.enabled) {
    // 404 rather than 403: a surface that is switched off does not exist, and
    // saying "forbidden" would advertise a feature nobody has ruled on.
    return res.status(404).json({ message: "These alerts are not available." })
  }

  // The same visibility predicate every public price surface uses. An offer
  // whose seller is closed or suspended is not something to promise news about.
  const visible = await visibleOfferIdsByIds(knex, [offer_id])
  if (!visible.includes(offer_id)) {
    return res.status(404).json({ message: "That item is not available." })
  }

  try {
    if (alert_type === "PRICE_DROP") {
      const effective = await effectivePriceFor(knex, offer_id, currency_code)
      if (!effective) {
        return res.status(409).json({
          message:
            "uBid cannot resolve a price for this item right now, so there is nothing a drop could be measured against.",
        })
      }
      const sub = await subscribePriceDrop(knex, {
        customer_id,
        offer_id,
        variant_id,
        currency_code,
        subscribed_price_minor: effective.amount_minor,
      })
      return res.status(201).json({ alert_subscription: view(sub) })
    }

    // ⛔ Unknown stock is not out of stock, and the repository refuses it.
    const stock = await stockForOffer(knex, offer_id)
    const sub = await subscribeBackInStock(
      knex,
      { customer_id, offer_id, variant_id, currency_code },
      stock
    )
    return res.status(201).json({ alert_subscription: view(sub) })
  } catch (e) {
    if (e instanceof AlertSubscriptionRejected) {
      // 409 rather than 400: nothing in the body is wrong — the world is not in
      // a state where this watch would mean anything.
      return res.status(409).json({ message: e.message })
    }
    throw e
  }
}
