import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sellerIdFrom } from "../../../lib/ubid-import/seller"
import { assertOwnsOffer, currentMandate, putMandate, sellerView } from "../../../lib/ubid-bargain/mandate"
import { acceptThresholdFor, counterFor, floorFor } from "../../../lib/ubid-bargain/engine"
import { priceContextFor } from "../../../lib/ubid-bargain/pricing"

/** GET /vendor/bargaining-mandate?offer_id= — the seller's own settings. */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const offerId = (req.query.offer_id as string) || null
  try { await assertOwnsOffer(knex, sellerId, offerId) }
  catch (e: any) { return res.status(e?.status ?? 404).json({ message: e?.message ?? "Listing not found" }) }
  const mandate = await currentMandate(knex, sellerId, offerId)

  /**
   * The preview plays the seller's own policy back to them in concrete money
   * before they grant authority — so "allow uBid to negotiate" is an informed
   * decision rather than a leap of faith.
   */
  let preview: any = null
  if (mandate && offerId) {
    const pc = await priceContextFor(knex, offerId, "preview")
    if (pc.effective != null && mandate.policy_kind === "GROSS_PRICE") {
      const E = pc.effective
      preview = {
        effective_price: E,
        floor: floorFor(mandate, E),
        accept_at_or_above: acceptThresholdFor(mandate, E),
        counters: Array.from({ length: mandate.max_rounds }, (_, r) => counterFor(mandate, E, r)),
      }
    }
  }
  res.json({ mandate: sellerView(mandate), preview })
}

/**
 * POST /vendor/bargaining-mandate — creates a NEW VERSION; never edits in place.
 * A negotiation already under way stays pinned to the version it began with.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const body = (req.body ?? {}) as any
  const { offer_id = null, enabled, ...patch } = body

  // A THRESHOLD IS NOT DELEGATION. Authority changes only when the seller says
  // so explicitly; storing a floor never switches automated selling on.
  if (enabled !== undefined) {
    patch.authority_mode = enabled ? "accept_and_counter" : "none"
  }
  try {
    await assertOwnsOffer(knex, sellerId, offer_id ?? null)
    const m = await putMandate(knex, sellerId, offer_id, patch,
      (req as any)?.auth_context?.actor_id ?? null)
    res.json({ mandate: sellerView(m) })
  } catch (e: any) {
    res.status(e?.status ?? 400).json({ message: String(e?.message ?? e) })
  }
}
