import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { resolveCategory, type CategoryResolution } from "../../../lib/ubid-import/category"
import { contentHash, normalise, parseCsv, validate } from "../../../lib/ubid-import/csv"
import { match } from "../../../lib/ubid-import/matcher"
import { event, id, jobCounts, makeDeps } from "../../../lib/ubid-import/repo"
import { sellerIdFrom } from "../../../lib/ubid-import/seller"

/**
 * POST /vendor/imports  — ingest a CSV, validate, and run the shadow matcher.
 *
 * The Golden Slice takes the CSV as a string in JSON rather than multipart:
 * the point is proving the pipeline, and multipart handling is orthogonal to
 * every risk this slice exists to retire.
 *
 * Nothing here writes to the catalogue. Items land in a review state and a
 * human decision is required before commit — shadow mode.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res.status(400).json({ type: "not_allowed", message: "x-seller-id header is required" })
  }
  const body = req.body as any
  const content: string = body?.content
  if (!content || typeof content !== "string") {
    return res.status(400).json({ type: "invalid_data", message: "content (CSV text) is required" })
  }

  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const jobId = id("uijob")
  await knex.raw(
    `INSERT INTO ubid_import_job (id, seller_id, status, filename, dry_run, created_by)
     VALUES (:id, :s, 'validating', :f, :d, :by)`,
    { id: jobId, s: sellerId, f: body?.filename ?? "upload.csv", d: !!body?.dry_run, by: (req as any).auth_context?.actor_id ?? null }
  )
  await event(knex, jobId, sellerId, "import.job.created", { filename: body?.filename, dry_run: !!body?.dry_run })

  const rows = parseCsv(content)
  const deps = makeDeps(knex)
  const seenHashes = new Set<string>()

  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i]
    const n = normalise(raw)
    const rawGtin = raw["gtin"] || raw["ean"] || raw["upc"] || raw["barcode"] || null
    const errs = validate(n, rawGtin)
    const hash = contentHash(n)
    const itemId = id("uiitem")

    let state = "pending"
    let cat: CategoryResolution | null = null
    let matchState: string | null = null
    let confidence: number | null = null
    let method: string | null = null
    let candidates: any = null
    let evidence: any = null

    if (errs.length) {
      state = "invalid"
      matchState = "INVALID"
      evidence = { validation: errs }
    } else if (seenHashes.has(hash)) {
      // duplicate row inside the same file — recorded, not silently dropped
      state = "skipped"
      evidence = { skipped: "duplicate row within this file" }
    } else {
      seenHashes.add(hash)
      // idempotency across runs: same seller, same external id, same content
      const { rows: prior } = await knex.raw(
        `SELECT id, state, offer_id FROM ubid_import_item
          WHERE seller_id=:s AND content_hash=:h AND state='committed' LIMIT 1`,
        { s: sellerId, h: hash }
      )
      if (prior.length) {
        state = "skipped"
        evidence = { skipped: "identical content already committed", prior_item: prior[0].id, offer_id: prior[0].offer_id }
      } else {
        const m = await match(n, sellerId, deps)
        matchState = m.state
        confidence = m.confidence
        method = m.method
        candidates = m.candidates
        evidence = m.evidence
        state = m.state === "PROPOSED_MATCH" ? "ready"
              : m.state === "AMBIGUOUS" ? "ambiguous"
              : "new_product"
      }
    }

    // A row that resolves to a canonical product uses that product's category:
    // a source's own taxonomy never reclassifies something already on uBid.
    // Only a row that could create a product needs a category of its own.
    if (state === "new_product" || state === "ambiguous") {
      cat = await resolveCategory(knex, {
        sourceKind: "csv", sellerId, external: n.category,
      })
    }

    await knex.raw(
      `INSERT INTO ubid_import_item
        (id, job_id, seller_id, row_number, external_id, content_hash, raw, normalised,
         gtin, sku, brand, state, invalid_reasons, match_state, match_confidence,
         match_method, candidate_ids, match_evidence, matched_variant_id,
         category_state, category_external, proposed_category_id, category_confidence,
         category_method, category_evidence)
       VALUES (:id,:job,:s,:rn,:ext,:h,:raw,:n,:g,:sku,:b,:st,:inv,:ms,:mc,:mm,:cand,:ev,:mv,
               :cst,:cext,:cid,:cconf,:cmeth,:cev)`,
      {
        id: itemId, job: jobId, s: sellerId, rn: i + 1, ext: n.external_id, h: hash,
        raw: JSON.stringify(raw), n: JSON.stringify(n), g: n.gtin, sku: n.sku, b: n.brand,
        st: state, inv: errs.length ? JSON.stringify(errs) : null,
        ms: matchState, mc: confidence, mm: method,
        cand: candidates ? JSON.stringify(candidates) : null,
        ev: evidence ? JSON.stringify(evidence) : null,
        // Only a row the matcher actually proposes a match for carries one.
        // A PROPOSED_NEW row can still have weak candidates, and storing the
        // best of them here made commit attach a "new product" row to a
        // product the matcher had already rejected.
        mv: matchState === "PROPOSED_MATCH" || matchState === "AMBIGUOUS"
          ? candidates?.[0]?.variant_id ?? null
          : null,
        cst: cat ? cat.state : "not_required",
        cext: n.category ?? null,
        cid: cat?.category_id ?? null,
        cconf: cat?.confidence ?? null,
        cmeth: cat?.method ?? null,
        cev: cat ? JSON.stringify(cat.evidence) : null,
      }
    )
    await event(knex, jobId, sellerId, "import.item.matched",
      { state, match_state: matchState, confidence, method }, itemId)
  }

  const counts = await jobCounts(knex, jobId)
  await knex.raw(
    `UPDATE ubid_import_job SET status='awaiting_review', counts=:c, updated_at=now() WHERE id=:j`,
    { c: JSON.stringify(counts), j: jobId }
  )
  res.status(201).json({ import_job: { id: jobId, seller_id: sellerId, status: "awaiting_review", counts } })
}

/** GET /vendor/imports — this seller's jobs only. */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) return res.status(400).json({ message: "x-seller-id header is required" })
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await knex.raw(
    `SELECT id, status, filename, counts, started_at, finished_at
       FROM ubid_import_job WHERE seller_id=:s ORDER BY created_at DESC LIMIT 50`,
    { s: sellerId }
  )
  res.json({ import_jobs: rows })
}
