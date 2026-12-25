import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { requireSellerId } from "../../../../lib/ubid-import/seller"

/** GET /vendor/imports/:id — job summary, scoped to the calling seller. */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = requireSellerId(req, res)
  if (!sellerId) return
  const { id } = req.params
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_import_job WHERE id=:id AND seller_id=:s`,
    { id, s: sellerId }
  )
  // A job belonging to another seller is reported as absent, not as forbidden:
  // existence itself is tenant information.
  if (!rows.length) return res.status(404).json({ message: "Import job not found" })
  res.json({ import_job: rows[0] })
}
