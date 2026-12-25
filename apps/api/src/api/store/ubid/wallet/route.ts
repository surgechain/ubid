import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { walletFor } from "../../../../lib/ubid-coupons/wallet"
import type { SqlRunner } from "../../../../lib/ubid-coupons/types"

/**
 * GET /store/ubid/wallet — the signed-in customer's coupons.
 *
 * Thin on purpose. It resolves who is asking and renders what `walletFor`
 * returns; every rule about what a coupon is worth, when it dies and whether it
 * can still be used lives in the library and, below that, in Medusa's own
 * promotion rows.
 *
 * 🔑 THE COUNTDOWN IS THE SERVER'S. `server_now` goes back with the list and
 * every `seconds_remaining` is measured against it, so the storefront renders
 * uBid's clock rather than the device's — a phone two days fast must not be
 * able to make a coupon look expired, or make an expired one look alive.
 *
 * 🔑 Scoped to the caller in SQL, not here. The customer id reaches the query
 * as a bind; there is no path through this route that reads another account's
 * wallet.
 *
 * An empty wallet is a successful answer, and the same answer the `coupon_wallet`
 * flag being off produces. That is deliberate: a disabled surface must look like
 * a quiet one.
 */

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customer_id = customerOf(req)
  if (!customer_id) {
    return res.status(401).json({ message: "Sign in to see your coupons." })
  }

  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const wallet = await walletFor(knex, customer_id)

  res.json({
    server_now: wallet.server_now,
    active: wallet.active,
    expiring: wallet.expiring,
    used: wallet.used,
    expired: wallet.expired,
    counts: {
      active: wallet.active.length,
      expiring: wallet.expiring.length,
      used: wallet.used.length,
      expired: wallet.expired.length,
    },
  })
}
