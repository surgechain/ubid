import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { beginInstall } from "../../../../lib/ubid-shopify/oauth"
import { secretStoreReady } from "../../../../lib/ubid-shopify/secrets"
import { sellerIdFrom } from "../../../../lib/ubid-import/seller"

/**
 * POST /vendor/shopify/connect  { shop }
 *
 * Step one of "Connect Shopify". Returns the authorisation URL the Seller
 * Center sends the merchant to; no credential exists yet and nothing is
 * imported. The refusal below is deliberate: a connector that cannot store a
 * token safely must not begin collecting one.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) return res.status(400).json({ message: "x-seller-id header is required" })
  if (!secretStoreReady()) {
    return res.status(503).json({
      type: "not_allowed",
      message: "Shopify connections are unavailable: uBid's secret store is not configured.",
    })
  }
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  try {
    const out = await beginInstall(knex, {
      sellerId,
      shop: (req.body as any)?.shop,
      createdBy: (req as any).auth_context?.actor_id ?? null,
      returnTo: (req.body as any)?.return_to ?? null,
    })
    res.status(201).json(out)
  } catch (e: any) {
    res.status(400).json({ type: "invalid_data", message: String(e?.message || e) })
  }
}
