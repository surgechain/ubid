import crypto from "crypto"
import { resolveCategory } from "../ubid-import/category"
import { match } from "../ubid-import/matcher"
import { event, jobCounts, makeDeps } from "../ubid-import/repo"
import { findLink } from "./links"
import { normaliseRow, sourceHash, validateShopify, type ShopifyRow } from "./normalise"

/**
 * Stage Shopify rows into the existing import pipeline.
 *
 * There is no Shopify matcher and no Shopify commit. This produces ImportItems
 * and then stops; review, matching thresholds, category rules, commit, pricing
 * and inventory are the engine the CSV Golden Slice proved.
 */

const id = (p: string) => `${p}_${crypto.randomBytes(12).toString("hex")}`

export const openJob = async (
  knex: any,
  { sourceId, sellerId, filename, createdBy }:
  { sourceId: string; sellerId: string; filename: string; createdBy: string | null }
): Promise<string> => {
  const jobId = id("uijob")
  await knex.raw(
    `INSERT INTO ubid_import_job (id, source_id, seller_id, status, filename, created_by)
     VALUES (:id,:src,:s,'queued',:f,:by)`,
    { id: jobId, src: sourceId, s: sellerId, f: filename, by: createdBy })
  await event(knex, jobId, sellerId, "import.job.created", { source_id: sourceId, filename })
  return jobId
}

export const setJobStatus = async (knex: any, jobId: string, status: string, error?: string) => {
  await knex.raw(
    `UPDATE ubid_import_job SET status=:st, error=:e, updated_at=now() WHERE id=:id`,
    { st: status, e: error ?? null, id: jobId })
}

export interface StageResult {
  staged: number
  already_linked: number
  invalid: number
  price_required: number
}

export const stageRows = async (
  knex: any,
  {
    jobId, sourceId, sellerId, rows, shopCurrency,
  }: {
    jobId: string; sourceId: string; sellerId: string
    rows: ShopifyRow[]; shopCurrency: string
  }
): Promise<StageResult> => {
  const deps = makeDeps(knex)
  const result: StageResult = { staged: 0, already_linked: 0, invalid: 0, price_required: 0 }
  const seen = new Set<string>()

  await setJobStatus(knex, jobId, "normalizing")

  let rowNumber = 0
  for (const raw of rows) {
    const n = normaliseRow(raw, shopCurrency)
    // Shopify can return the same variant twice across a paged bulk result.
    // The database refuses a duplicate too; this keeps the job honest about it.
    if (seen.has(n.external_variant_id)) continue
    seen.add(n.external_variant_id)
    rowNumber++

    // A variant uBid already carries is a synchronisation case, not an import
    // case. Re-importing it would ask the seller to review something they have
    // already reviewed — which is what makes a second initial import idempotent.
    const link = await findLink(knex, sourceId, n.external_variant_id)
    if (link && link.sync_status === "linked") {
      result.already_linked++
      await knex.raw(
        `INSERT INTO ubid_import_item
           (id, job_id, source_id, seller_id, row_number, external_id, external_product_id,
            content_hash, raw, normalised, gtin, sku, brand, state, match_evidence,
            price_state, source_price, source_currency, offer_id)
         VALUES (:id,:job,:src,:s,:rn,:ext,:ep,:h,:raw,:n,:g,:sku,:b,'skipped',:ev,:ps,:sp,:sc,:o)`,
        {
          id: id("uiitem"), job: jobId, src: sourceId, s: sellerId, rn: rowNumber,
          ext: n.external_variant_id, ep: n.external_product_id, h: sourceHash(n),
          raw: JSON.stringify(raw), n: JSON.stringify(n.normalised),
          g: n.normalised.gtin, sku: n.normalised.sku, b: n.normalised.brand,
          ev: JSON.stringify({ skipped: "already imported from this store; kept in sync instead",
                               link_id: link.id }),
          ps: n.price_state, sp: n.source_price, sc: n.source_currency,
          o: link.seller_offer_id,
        })
      continue
    }

    const errs = validateShopify(n)
    let state = "pending"
    let matchState: string | null = null
    let confidence: number | null = null
    let method: string | null = null
    let candidates: any = null
    let evidence: any = null

    if (errs.length) {
      state = "invalid"
      matchState = "INVALID"
      evidence = { validation: errs }
      result.invalid++
    } else {
      const m = await match(n.normalised, sellerId, deps)
      matchState = m.state
      confidence = m.confidence
      method = m.method
      candidates = m.candidates
      evidence = m.evidence
      state = m.state === "PROPOSED_MATCH" ? "ready"
            : m.state === "AMBIGUOUS" ? "ambiguous"
            : "new_product"
      result.staged++
      if (n.price_state === "required_php") result.price_required++
    }

    // Only a row that could create a product needs a category of its own: a row
    // resolving to an existing canonical product keeps the category uBid gave
    // that product, whatever this merchant's store calls it.
    const cat = (state === "new_product" || state === "ambiguous")
      ? await resolveCategory(knex, { sourceKind: "shopify", sellerId, external: n.category_external })
      : null

    await knex.raw(
      `INSERT INTO ubid_import_item
        (id, job_id, source_id, seller_id, row_number, external_id, external_product_id,
         content_hash, raw, normalised, gtin, sku, brand, state, invalid_reasons,
         match_state, match_confidence, match_method, candidate_ids, match_evidence,
         matched_variant_id, category_state, category_external, proposed_category_id,
         category_confidence, category_method, category_evidence,
         price_state, source_price, source_currency)
       VALUES (:id,:job,:src,:s,:rn,:ext,:ep,:h,:raw,:n,:g,:sku,:b,:st,:inv,
               :ms,:mc,:mm,:cand,:ev,:mv,:cst,:cext,:cid,:cconf,:cmeth,:cev,:ps,:sp,:sc)`,
      {
        id: id("uiitem"), job: jobId, src: sourceId, s: sellerId, rn: rowNumber,
        ext: n.external_variant_id, ep: n.external_product_id, h: sourceHash(n),
        raw: JSON.stringify(raw), n: JSON.stringify(n.normalised),
        g: n.normalised.gtin, sku: n.normalised.sku, b: n.normalised.brand,
        st: state, inv: errs.length ? JSON.stringify(errs) : null,
        ms: matchState, mc: confidence, mm: method,
        cand: candidates ? JSON.stringify(candidates) : null,
        ev: evidence ? JSON.stringify(evidence) : null,
        // Same rule the CSV path was refrozen with: a candidate the matcher
        // rejected is not a match, and must never be honoured at commit.
        mv: matchState === "PROPOSED_MATCH" || matchState === "AMBIGUOUS"
          ? candidates?.[0]?.variant_id ?? null : null,
        cst: cat ? cat.state : "not_required",
        cext: n.category_external, cid: cat?.category_id ?? null,
        cconf: cat?.confidence ?? null, cmeth: cat?.method ?? null,
        cev: cat ? JSON.stringify(cat.evidence) : null,
        ps: n.price_state, sp: n.source_price, sc: n.source_currency,
      })
  }

  const counts = await jobCounts(knex, jobId)
  await knex.raw(
    `UPDATE ubid_import_job SET status='awaiting_review', counts=:c, updated_at=now() WHERE id=:j`,
    { c: JSON.stringify({ ...counts, ...result }), j: jobId })
  await event(knex, jobId, sellerId, "import.job.staged", { ...result })
  return result
}
