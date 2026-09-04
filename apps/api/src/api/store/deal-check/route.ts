import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { dealCheck } from "../../../lib/ubid-bargain/dealcheck"
import { ProposalError } from "../../../lib/ubid-proposals/service"

/**
 * POST /store/deal-check — "See if uBid can get you a better price."
 *
 * Returns one of four consumer outcomes and never exposes the seller's floor,
 * thresholds, ladder or mandate. Buy Now does not depend on this route.
 */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customerId = (req as any)?.auth_context?.actor_id
  if (!customerId) {
    return res.status(401).json({ message: "Sign in to check for a better price." })
  }
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const body = (req.body ?? {}) as any
  try {
    const result = await dealCheck(req.scope, knex, {
      customerId,
      offerId: String(body.offer_id ?? ""),
      amount: Number(body.amount),
      quantity: body.quantity != null ? Number(body.quantity) : 1,
    })
    return res.json(result)
  } catch (e: any) {
    if (e instanceof ProposalError) return res.status(e.status).json({ message: e.message })
    throw e
  }
}
