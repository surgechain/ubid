import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { cartNudgesFor } from "../../../../lib/ubid-engagement/cart-nudges"
import type { CartNudge } from "../../../../lib/ubid-engagement/cart-nudges"

/**
 * GET /store/ubid/cart-nudges?cart_id=… — what is true about this cart.
 *
 * The route resolves nothing and decides nothing. It hands the cart id to
 * `cartNudgesFor` and returns the list, so the rule for what may be said about
 * a price or a stock level lives in exactly one place. `server_now` goes back
 * with it so the storefront reasons from uBid's clock rather than the device's.
 *
 * 🔑 An empty `nudges` is a successful answer, and the common one: a cart with
 * nothing notable in it gets nothing said about it. The same empty list is what
 * the `cart_nudges` flag being off returns, which is deliberate — a disabled
 * surface must be indistinguishable from a quiet one.
 */

type SqlRunner = {
  raw: (
    sql: string,
    binds?: Record<string, unknown>
  ) => Promise<{ rows: Array<Record<string, unknown>> }>
}

const stringParam = (value: unknown): string =>
  typeof value === "string" ? value.trim() : ""

export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const cart_id = stringParam(req.query.cart_id)
  if (!cart_id) {
    return res
      .status(400)
      .json({ message: "cart_id is required." })
  }

  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const result = await cartNudgesFor(knex, cart_id)

  const nudges: CartNudge[] = result.nudges
  res.json({
    cart_id: result.cart_id,
    server_now: result.server_now.toISOString(),
    nudges,
  })
}
