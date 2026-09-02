import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sellerIdFrom } from "../../../../../lib/ubid-import/seller"

/**
 * GET /vendor/imports/:id/items — the seller review surface.
 * Filter with ?state=ready|ambiguous|new_product|invalid|skipped|committed
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  const { id } = req.params
  const state = (req.query.state as string) || null
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)

  const { rows: job } = await knex.raw(
    `SELECT id FROM ubid_import_job WHERE id=:id AND seller_id=:s`, { id, s: sellerId })
  if (!job.length) return res.status(404).json({ message: "Import job not found" })

  const { rows } = await knex.raw(
    `SELECT id, row_number, state, sku, gtin, normalised, match_state, match_confidence,
            match_method, candidate_ids, match_evidence, invalid_reasons, decision,
            matched_variant_id, decided_variant_id, offer_id, created_product_id, commit_error
       FROM ubid_import_item
      WHERE job_id=:id ${state ? "AND state=:st" : ""}
      ORDER BY row_number`,
    state ? { id, st: state } : { id }
  )
  const { rows: summary } = await knex.raw(
    `SELECT state, count(*)::int AS n FROM ubid_import_item WHERE job_id=:id GROUP BY state`, { id })
  res.json({ items: rows, summary })
}
