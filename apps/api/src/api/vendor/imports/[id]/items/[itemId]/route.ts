import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { event } from "../../../../../../lib/ubid-import/repo"
import { sellerIdFrom } from "../../../../../../lib/ubid-import/seller"

/**
 * POST /vendor/imports/:id/items/:itemId — record the human decision.
 * body: { decision: 'accept'|'reject'|'relink', variant_id? }
 *
 * This is what authorises a commit in the Golden Slice. The matcher only ever
 * proposes; nothing is published on confidence alone.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  const { id, itemId } = req.params
  const { decision, variant_id } = (req.body as any) || {}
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

  const nextState = decision === "reject" ? "rejected" : item.state
  await knex.raw(
    `UPDATE ubid_import_item
        SET decision=:d, decided_variant_id=:v, decided_by=:by, decided_at=now(),
            state=:st, updated_at=now()
      WHERE id=:id`,
    {
      d: decision,
      v: decision === "relink" ? variant_id : (item.decided_variant_id ?? null),
      by: (req as any).auth_context?.actor_id ?? null,
      st: nextState, id: itemId,
    }
  )
  await event(knex, id, sellerId, "import.item.decided",
    { decision, variant_id: variant_id ?? null, from_state: item.state, to_state: nextState }, itemId)
  res.json({ item: { id: itemId, decision, state: nextState } })
}
