import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ShopifyAuthError } from "../../../../../../lib/ubid-shopify/client"
import { shopInfo } from "../../../../../../lib/ubid-shopify/client"
import { openJob, setJobStatus, stageRows } from "../../../../../../lib/ubid-shopify/ingest"
import { bulkFetchRows } from "../../../../../../lib/ubid-shopify/reconcile"
import { credsFor, findSource, setSyncState } from "../../../../../../lib/ubid-shopify/sources"
import { requireSellerId } from "../../../../../../lib/ubid-import/seller"

/**
 * POST /vendor/shopify/sources/:id/import — the initial catalogue acquisition.
 *
 * A bulk query, not thousands of paged requests: a real merchant catalogue is
 * tens of thousands of variants and Shopify provides a mechanism for exactly
 * this. The result is staged for review; nothing is published here.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = requireSellerId(req, res)
  if (!sellerId) return
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const src = await findSource(knex, req.params.id, sellerId)
  if (!src) return res.status(404).json({ message: "Shopify connection not found" })

  const creds = await credsFor(knex, src)
  if (!creds) {
    await setSyncState(knex, src.id, "REAUTH_REQUIRED", "no usable credential for this store")
    return res.status(409).json({
      type: "not_allowed",
      message: "This Shopify connection needs to be reconnected before it can import.",
    })
  }

  const jobId = await openJob(knex, {
    sourceId: src.id, sellerId: src.seller_id,
    filename: `shopify:${src.external_ref}`,
    createdBy: (req as any).auth_context?.actor_id ?? null,
  })

  try {
    await setSyncState(knex, src.id, "INITIAL_IMPORT", null)
    await setJobStatus(knex, jobId, "fetching")
    const currency = (await shopInfo(creds)).currencyCode
    const rows = await bulkFetchRows(creds, "")
    const result = await stageRows(knex, {
      jobId, sourceId: src.id, sellerId: src.seller_id, rows, shopCurrency: currency,
    })
    await knex.raw(
      `UPDATE ubid_import_source SET source_currency=:c, updated_at=now() WHERE id=:id`,
      { c: currency.toLowerCase(), id: src.id })
    await setSyncState(knex, src.id, "ACTIVE", null)
    res.status(201).json({ import_job: { id: jobId, status: "awaiting_review" }, result,
                           shop_currency: currency })
  } catch (e: any) {
    const auth = e instanceof ShopifyAuthError
    await setJobStatus(knex, jobId, "failed", String(e?.message || e))
    await setSyncState(knex, src.id, auth ? "REAUTH_REQUIRED" : "SYNC_ERROR", String(e?.message || e))
    res.status(auth ? 409 : 502).json({
      type: auth ? "not_allowed" : "unexpected_state",
      message: auth
        ? "Shopify no longer accepts this connection. Reconnect the store to continue."
        : `Shopify could not be read right now: ${String(e?.message || e)}`,
      import_job: { id: jobId, status: "failed" },
    })
  }
}
