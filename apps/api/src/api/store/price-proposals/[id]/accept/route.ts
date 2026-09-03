import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { accept, ProposalError } from "../../../../../lib/ubid-proposals/service"
import { buyerView } from "../../../../../lib/ubid-proposals/types"

/** POST /store/price-proposals/:id/accept — the buyer accepts the seller's counter. */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customerId = (req as any)?.auth_context?.actor_id
  if (!customerId) return res.status(401).json({ message: "Sign in to accept this offer." })
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  try {
    const p = await accept(req.scope, knex, req.params.id, { type: "buyer", id: customerId })
    res.json({ price_proposal: buyerView(p) })
  } catch (e: any) {
    if (e instanceof ProposalError) return res.status(e.status).json({ message: e.message })
    throw e
  }
}
