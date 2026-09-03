import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { withdraw, ProposalError } from "../../../../../lib/ubid-proposals/service"
import { buyerView } from "../../../../../lib/ubid-proposals/types"

/** POST /store/price-proposals/:id/withdraw */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customerId = (req as any)?.auth_context?.actor_id
  if (!customerId) return res.status(401).json({ message: "Sign in to withdraw this offer." })
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  try {
    const p = await withdraw(req.scope, knex, req.params.id, customerId)
    res.json({ price_proposal: buyerView(p) })
  } catch (e: any) {
    if (e instanceof ProposalError) return res.status(e.status).json({ message: e.message })
    throw e
  }
}
