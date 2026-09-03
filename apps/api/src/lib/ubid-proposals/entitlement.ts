import { Modules } from "@medusajs/framework/utils"
import type { PriceProposal } from "./types"

/**
 * The negotiated price is a price list of its own, carrying:
 *
 *   price list rule  price_proposal_id = <this proposal>
 *   price rule       offer_id          = <this SellerOffer>
 *
 * The pricing engine applies a price only when EVERY rule matches the context,
 * so a buyer whose context carries no `price_proposal_id` cannot see or pay it.
 * The public SellerOffer price is never touched — that is what lets buyer A hold
 * ₱900 while buyer B still pays ₱1,200.
 *
 * `ends_at` makes expiry structural: the engine stops applying the price even if
 * no application code ever runs.
 *
 * This goes through the pricing module rather than raw SQL on purpose. The
 * module keeps a cache of which rule attributes exist, and a price list written
 * behind its back is silently ignored until that cache happens to refresh — the
 * negotiated price then simply does not apply, with nothing in the logs.
 *
 * The price is deliberately NOT linked to the offer (`offer_offer_pricing_price`):
 * a linked price counts as owned by the offer, and a routine base-price edit that
 * does not pass it back would delete it.
 */
export const createEntitlement = async (
  scope: any, proposal: PriceProposal, priceSetId: string, ttlHours: number
): Promise<{ price_list_id: string; expires_at: string }> => {
  const pricing = scope.resolve(Modules.PRICING)
  const startsAt = new Date()
  const endsAt = new Date(startsAt.getTime() + ttlHours * 3600 * 1000)

  const created = await pricing.createPriceLists([
    {
      title: `Negotiated ${proposal.id}`,
      description: "buyer-specific negotiated price (ADR-005)",
      type: "sale",
      status: "active",
      starts_at: startsAt,
      ends_at: endsAt,
      rules: { price_proposal_id: [proposal.id] },
      prices: [
        {
          amount: Number(proposal.amount),
          currency_code: proposal.currency_code,
          price_set_id: priceSetId,
          rules: { offer_id: proposal.offer_id },
        },
      ],
    } as any,
  ])

  const list = Array.isArray(created) ? created[0] : created
  return { price_list_id: list.id, expires_at: endsAt.toISOString() }
}

/** Stops a negotiated price applying, without touching any public price. */
export const deactivateEntitlement = async (scope: any, priceListId: string | null) => {
  if (!priceListId) return
  const pricing = scope.resolve(Modules.PRICING)
  await pricing.updatePriceLists([{ id: priceListId, status: "draft" }] as any)
}
