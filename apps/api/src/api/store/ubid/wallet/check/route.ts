import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { couponApplicable } from "../../../../../lib/ubid-coupons/wallet"
import type { SqlRunner } from "../../../../../lib/ubid-coupons/types"

/**
 * GET /store/ubid/wallet/check?code=…&item_total=… — may this coupon be used?
 *
 * ⛔ AN EXPIRED COUPON IS NEVER APPLICABLE HERE, because the answer is computed
 * from the campaign's real `ends_at` at request time — the same row Medusa's
 * promotion engine checks when the cart actually applies the code. The two
 * cannot disagree, which is the point: a storefront that shows "apply" on a
 * dead coupon has already failed the buyer by the time the cart refuses it.
 *
 * ⛔ This route DECIDES NOTHING ABOUT MONEY. It does not compute a discount and
 * it does not touch the cart. Applying the coupon is `POST /store/carts/:id/
 * promotions`, which runs Medusa's promotion engine; this is the "can I?" that
 * lets a wallet grey out a button, and it is advisory by construction.
 *
 * 🔑 An unknown code and somebody else's code get the SAME sentence. Confirming
 * that a code exists but belongs to another account is how a code gets hunted.
 */

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

const stringParam = (value: unknown): string =>
  typeof value === "string" ? value.trim() : ""

const intParam = (value: unknown): number | null => {
  if (typeof value !== "string") return null
  const n = Number(value.trim())
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customer_id = customerOf(req)
  if (!customer_id) {
    return res.status(401).json({ message: "Sign in to use a coupon." })
  }

  const code = stringParam(req.query.code).toUpperCase()
  if (!code) {
    return res.status(400).json({ message: "code is required." })
  }

  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const result = await couponApplicable(knex, {
    customer_id,
    code,
    // Minor units, the same attribute (`item_total`) the promotion's minimum
    // spend rule is written against, so both sides judge the same number.
    item_total_minor: intParam(req.query.item_total),
  })

  res.json({
    server_now: new Date().toISOString(),
    applicable: result.applicable,
    reason: result.reason,
    coupon: result.coupon,
  })
}
