import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { commitJob } from "../../../../../lib/ubid-import/commit"
import { sellerIdFrom } from "../../../../../lib/ubid-import/seller"

/** POST /vendor/imports/:id/commit — write accepted items into the catalogue. */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  const { id } = req.params
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)

  const { rows } = await knex.raw(
    `SELECT id, dry_run FROM ubid_import_job WHERE id=:id AND seller_id=:s`, { id, s: sellerId })
  if (!rows.length) return res.status(404).json({ message: "Import job not found" })
  if (rows[0].dry_run) {
    return res.status(400).json({ message: "This job is a dry run and cannot be committed" })
  }

  await knex.raw(`UPDATE ubid_import_job SET status='committing', updated_at=now() WHERE id=:id`, { id })
  const result = await commitJob(req.scope, knex, id, sellerId)
  res.json({ import_job: { id, status: "completed" }, result })
}
