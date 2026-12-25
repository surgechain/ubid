import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { requireSellerId } from "../../../../../lib/ubid-import/seller"

/**
 * GET /vendor/imports/:id/items — the seller review surface.
 * Filter with ?state=ready|ambiguous|new_product|invalid|skipped|committed
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = requireSellerId(req, res)
  if (!sellerId) return
  const { id } = req.params
  const state = (req.query.state as string) || null
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)

  const { rows: job } = await knex.raw(
    `SELECT id FROM ubid_import_job WHERE id=:id AND seller_id=:s`, { id, s: sellerId })
  if (!job.length) return res.status(404).json({ message: "Import job not found" })

  const { rows } = await knex.raw(
    `SELECT id, row_number, state, sku, gtin, normalised, match_state, match_confidence,
            match_method, candidate_ids, match_evidence, invalid_reasons, decision,
            matched_variant_id, decided_variant_id, offer_id, created_product_id, commit_error,
            category_state, category_external, proposed_category_id, category_confidence,
            category_method, category_evidence, decided_category_id,
            source_id, external_id, price_state, source_price, source_currency
       FROM ubid_import_item
      WHERE job_id=:id ${state ? "AND state=:st" : ""}
      ORDER BY row_number`,
    state ? { id, st: state } : { id }
  )
  // A row can match a product whose name the seller's own file never carried
  // (a bare SKU line, for instance). Accepting a match you cannot see is not a
  // decision, so resolve the candidate's real uBid name for the review screen.
  const variantIds = [...new Set(rows.flatMap((r: any) =>
    [r.matched_variant_id, ...(r.candidate_ids ?? []).map((c: any) => c?.variant_id)].filter(Boolean)))]
  const names: Record<string, { product_title: string; variant_title: string | null }> = {}
  if (variantIds.length) {
    const { rows: vs } = await knex.raw(
      `SELECT v.id, p.title AS product_title, v.title AS variant_title
         FROM product_variant v JOIN product p ON p.id = v.product_id
        WHERE v.id = ANY(:ids) AND v.deleted_at IS NULL`, { ids: variantIds })
    for (const v of vs) names[v.id] = { product_title: v.product_title, variant_title: v.variant_title }
  }
  for (const r of rows as any[]) {
    const best = r.matched_variant_id ?? r.candidate_ids?.[0]?.variant_id ?? null
    r.matched_product = best ? names[best] ?? null : null
  }

  // Name the categories the rows point at: a seller confirming a department
  // needs to read "Toys & Games", not an id.
  const catIds = [...new Set(rows.flatMap((r: any) =>
    [r.decided_category_id, r.proposed_category_id].filter(Boolean)))]
  const catNames: Record<string, string> = {}
  if (catIds.length) {
    const { rows: cs } = await knex.raw(
      `SELECT id, name FROM product_category WHERE id = ANY(:ids)`, { ids: catIds })
    for (const c of cs) catNames[c.id] = c.name
  }
  for (const r of rows as any[]) {
    const chosen = r.decided_category_id ?? r.proposed_category_id
    r.category_name = chosen ? catNames[chosen] ?? null : null
  }

  const { rows: summary } = await knex.raw(
    `SELECT state, count(*)::int AS n FROM ubid_import_item WHERE job_id=:id GROUP BY state`, { id })
  res.json({ items: rows, summary })
}
