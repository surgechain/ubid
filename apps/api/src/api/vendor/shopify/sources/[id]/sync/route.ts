import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { reconcileSource } from "../../../../../../lib/ubid-shopify/reconcile"
import { findSource } from "../../../../../../lib/ubid-shopify/sources"
import { requireSellerId } from "../../../../../../lib/ubid-import/seller"

/**
 * POST /vendor/shopify/sources/:id/sync  { mode?: 'incremental' | 'full' }
 *
 * The same reconciliation the schedule runs, on demand. A seller who suspects
 * uBid is out of date should be able to prove it rather than wait for a job.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = requireSellerId(req, res)
  if (!sellerId) return
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const src = await findSource(knex, req.params.id, sellerId)
  if (!src) return res.status(404).json({ message: "Shopify connection not found" })

  const mode = (req.body as any)?.mode === "incremental" ? "incremental" : "full"
  const result = await reconcileSource(req.scope, knex, src, {
    mode, since: mode === "incremental" ? src.last_synced_at : null,
  })
  res.json({ result })
}
