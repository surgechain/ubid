import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { rememberCategory } from "../../../../../../lib/ubid-import/category"
import { event } from "../../../../../../lib/ubid-import/repo"
import { requireSellerId } from "../../../../../../lib/ubid-import/seller"

/**
 * POST /vendor/imports/:id/items/:itemId — record the human decision.
 * body: { decision: 'accept'|'reject'|'relink', variant_id? }
 *
 * This is what authorises a commit in the Golden Slice. The matcher only ever
 * proposes; nothing is published on confidence alone.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = requireSellerId(req, res)
  if (!sellerId) return
  const { id, itemId } = req.params
  const { decision, variant_id, category_id, price } = (req.body as any) || {}
  if (!["accept", "reject", "relink"].includes(decision)) {
    return res.status(400).json({ message: "decision must be accept, reject or relink" })
  }
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)

  const { rows } = await knex.raw(
    `SELECT i.* FROM ubid_import_item i
      JOIN ubid_import_job j ON j.id = i.job_id
     WHERE i.id=:item AND i.job_id=:job AND j.seller_id=:s`,
    { item: itemId, job: id, s: sellerId }
  )
  if (!rows.length) return res.status(404).json({ message: "Import item not found" })
  const item = rows[0]
  if (item.state === "invalid") {
    return res.status(400).json({ message: "An invalid row cannot be accepted; fix it at source and re-import" })
  }
  if (decision === "relink" && !variant_id) {
    return res.status(400).json({ message: "relink requires variant_id" })
  }

  // Ruling 8: a source that does not quote PHP produces a staged row with no
  // price, and the seller supplies one here. uBid never converts a foreign
  // price into pesos on the seller's behalf — a wrong marketplace price is a
  // real loss, and an invented exchange rate is a wrong price with a decimal
  // point. `price_state` is NULL for every CSV row, so this branch is
  // unreachable from the frozen CSV path.
  if (item.price_state === "required_php" && decision !== "reject") {
    const supplied = price === undefined || price === null || price === "" ? null : Number(price)
    const already = Number(item.normalised?.price)
    if (supplied === null && !(Number.isFinite(already) && already > 0)) {
      return res.status(400).json({
        type: "invalid_data",
        message:
          `This item is priced in ${String(item.source_currency || "another currency").toUpperCase()} ` +
          `on the source store. Enter the price in PHP to import it.`,
      })
    }
    if (supplied !== null) {
      if (!Number.isFinite(supplied) || supplied <= 0) {
        return res.status(400).json({ type: "invalid_data", message: "The PHP price must be greater than zero" })
      }
      await knex.raw(
        `UPDATE ubid_import_item
            SET normalised = jsonb_set(
                  jsonb_set(normalised, '{price}', to_jsonb(:p::numeric)),
                  '{currency_code}', '"php"'::jsonb),
                price_state = 'ok', updated_at = now()
          WHERE id = :id`,
        { p: supplied, id: itemId })
    }
  }

  // A category may only be set to something that already exists in uBid's tree.
  // An import can never create a department — ADR-003 — so an unknown id is a
  // rejection, not an invitation to invent one.
  let decidedCategory: string | null = item.decided_category_id ?? null
  if (category_id) {
    const { rows: cat } = await knex.raw(
      `SELECT id FROM product_category
        WHERE id = :c AND deleted_at IS NULL AND is_active = true AND is_internal = false`,
      { c: category_id }
    )
    if (!cat.length) {
      return res.status(400).json({ message: "Unknown uBid category" })
    }
    decidedCategory = category_id
  }

  const nextState = decision === "reject" ? "rejected" : item.state
  await knex.raw(
    `UPDATE ubid_import_item
        SET decision=:d, decided_variant_id=:v, decided_by=:by, decided_at=now(),
            state=:st, decided_category_id=:dc,
            category_state=CASE WHEN :dc::text IS NOT NULL THEN 'mapped' ELSE category_state END,
            updated_at=now()
      WHERE id=:id`,
    {
      d: decision,
      v: decision === "relink" ? variant_id : (item.decided_variant_id ?? null),
      by: (req as any).auth_context?.actor_id ?? null,
      st: nextState, dc: decidedCategory, id: itemId,
    }
  )

  // Remember it for this seller only, so their next import of the same source
  // category resolves without asking again — and nobody else's does.
  if (category_id && item.category_external) {
    await rememberCategory(knex, {
      sourceKind: "csv", sellerId, external: item.category_external,
      categoryId: category_id,
      decidedBy: (req as any).auth_context?.actor_id ?? null,
    })
  }
  await event(knex, id, sellerId, "import.item.decided",
    { decision, variant_id: variant_id ?? null, category_id: decidedCategory,
      from_state: item.state, to_state: nextState }, itemId)
  res.json({ item: { id: itemId, decision, state: nextState, category_id: decidedCategory } })
}
