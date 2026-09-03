import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { createProposal, ProposalError } from "../../../lib/ubid-proposals/service"
import { expireDue, listForCustomer } from "../../../lib/ubid-proposals/repo"
import { buyerView } from "../../../lib/ubid-proposals/types"

const customerOf = (req: any): string | null => req?.auth_context?.actor_id ?? null

/** POST /store/price-proposals — "Make an offer" on one SellerOffer. */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customerId = customerOf(req)
  if (!customerId) return res.status(401).json({ message: "Sign in to make an offer." })
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const body = (req.body ?? {}) as any
  try {
    const proposal = await createProposal(knex, {
      customerId,
      offerId: String(body.offer_id ?? ""),
      amount: Number(body.amount),
      quantity: Number(body.quantity ?? 1),
      idempotencyKey: (req.headers["idempotency-key"] as string) ?? body.idempotency_key ?? null,
    })
    return res.status(201).json({ price_proposal: buyerView(proposal) })
  } catch (e: any) {
    if (e instanceof ProposalError) return res.status(e.status).json({ message: e.message })
    throw e
  }
}

/** GET /store/price-proposals — "My offers". */
export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customerId = customerOf(req)
  if (!customerId) return res.status(401).json({ message: "Sign in to see your offers." })
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  await expireDue(knex)
  const rows = await listForCustomer(knex, customerId)
  res.json({ price_proposals: rows.map(buyerView), count: rows.length })
}
