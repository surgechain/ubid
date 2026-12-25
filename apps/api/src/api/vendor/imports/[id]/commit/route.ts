import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { commitJob } from "../../../../../lib/ubid-import/commit"
import { requireSellerId } from "../../../../../lib/ubid-import/seller"
import { event } from "../../../../../lib/ubid-import/repo"
import { linkCommittedItems } from "../../../../../lib/ubid-shopify/sync"

/** POST /vendor/imports/:id/commit — write accepted items into the catalogue. */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = requireSellerId(req, res)
  if (!sellerId) return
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

  // A connector job additionally records where each committed offer came from,
  // so later synchronisation can find it. The commit engine itself is untouched
  // — it does not know Shopify exists, and must not learn.
  let linked = 0
  let link_error: string | null = null
  const { rows: src } = await knex.raw(
    `SELECT s.kind FROM ubid_import_job j
       JOIN ubid_import_source s ON s.id = j.source_id
      WHERE j.id = :id`, { id })
  if (src[0]?.kind === "shopify") {
    // By the time this runs the commit engine has already created the offers and
    // they are durable. Failing to record where they came from is a connector
    // bookkeeping failure, and reporting it as a failed commit is a lie that
    // invites the seller to import everything a second time.
    //
    // It must not be swallowed either: without a link nothing will ever
    // synchronise this offer again, so it is recorded against the job and
    // returned to the caller.
    // Imported statically, not with a dynamic import(): a runtime import()
    // is handed to Node's native ESM resolver, which cannot resolve an
    // extensionless specifier, so it failed with MODULE_NOT_FOUND on every
    // commit. Static specifiers are rewritten by the transpiler — which is why
    // the webhook and release routes have always loaded this module.
    try {
      linked = await linkCommittedItems(knex, id)
    } catch (e: any) {
      link_error = String(e?.stack || e?.message || e).slice(0, 1000)
      console.error("[ubid-shopify] linkCommittedItems failed for job " + id, e)
      try {
        await event(knex, id, sellerId, "import.link.failed", { error: link_error })
      } catch {}
    }
  }

  res.json({ import_job: { id, status: "completed" }, result, linked, link_error })
}
