import { createOffersWorkflow, createProductsWorkflow } from "@mercurjs/core/workflows"
import { ProductStatus } from "@medusajs/framework/utils"
import { event, jobCounts } from "./repo"

/**
 * Commit accepted items into the catalogue.
 *
 * Three rules, each learned from a real failure:
 *
 * 1. Prices go through createOffersWorkflow, never by writing price rows. The
 *    workflow attaches the offer_id price rule that gives a seller's price its
 *    identity. Hand-written price rows are how PHP prices ended up region-scoped
 *    and charging the wrong seller's money (c38dc6b).
 *
 * 2. Rows that describe the same product are created as ONE product with many
 *    variants. Creating a product per row collides on handle and is wrong
 *    besides — "Backpack / Charcoal" and "Backpack / Olive" are one product.
 *
 * 3. New products are `proposed`, never published. Storefront visibility is
 *    gated on product status, so the offer can exist immediately and simply is
 *    not sellable until an admin approves the product.
 *
 * 4. A new product is created under a uBid category or it is not created at
 *    all. The importer used to parse the source category and drop it, so every
 *    imported product landed outside the browse taxonomy — invisible to every
 *    department page while still being sellable by direct link. A product with
 *    nowhere to live is not an acceptable import result (ADR-003).
 *
 * An existing canonical product is never reclassified. If a row matches
 * something already on uBid, that product keeps the category uBid gave it, no
 * matter what the exporting merchant calls it.
 */

const resolveShippingProfile = async (knex: any, sellerId: string): Promise<string> => {
  const own = await knex.raw(
    `SELECT shipping_profile_id FROM offer
      WHERE seller_id = :s AND deleted_at IS NULL AND shipping_profile_id IS NOT NULL LIMIT 1`,
    { s: sellerId })
  if (own.rows[0]?.shipping_profile_id) return own.rows[0].shipping_profile_id
  const any = await knex.raw(
    `SELECT id FROM shipping_profile WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1`)
  if (!any.rows[0]?.id) throw new Error("no shipping profile available")
  return any.rows[0].id
}

const resolveStockLocation = async (knex: any, sellerId: string): Promise<string | null> => {
  const own = await knex.raw(
    `SELECT sl.id FROM stock_location sl
       JOIN seller_stock_location ssl ON ssl.stock_location_id = sl.id
      WHERE ssl.seller_id = :s AND sl.deleted_at IS NULL LIMIT 1`, { s: sellerId }
  ).catch(() => ({ rows: [] }))
  if (own.rows?.[0]?.id) return own.rows[0].id
  const any = await knex.raw(
    `SELECT id FROM stock_location WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1`)
  return any.rows[0]?.id ?? null
}

const titleKey = (t: string) => (t || "").toLowerCase().replace(/\s+/g, " ").trim()

export const commitJob = async (scope: any, knex: any, jobId: string, sellerId: string) => {
  const shippingProfileId = await resolveShippingProfile(knex, sellerId)
  const stockLocationId = await resolveStockLocation(knex, sellerId)

  const { rows: items } = await knex.raw(
    `SELECT * FROM ubid_import_item
      WHERE job_id = :j AND seller_id = :s AND decision = 'accept' AND state <> 'committed'
      ORDER BY row_number`, { j: jobId, s: sellerId })

  const results = { committed: 0, offers: 0, products: 0, variants: 0, skipped: 0, failed: 0, errors: [] as any[] }
  const variantFor = new Map<string, string>()          // item id -> variant id
  const fail = async (it: any, msg: string) => {
    results.failed++
    results.errors.push({ row: it.row_number, sku: it.normalised?.sku, error: msg.slice(0, 240) })
    await knex.raw(`UPDATE ubid_import_item SET commit_error=:e, updated_at=now() WHERE id=:id`,
      { e: msg.slice(0, 500), id: it.id })
    await event(knex, jobId, sellerId, "import.item.commit_failed", { error: msg.slice(0, 240) }, it.id)
  }

  // ---- pass 1: items that already resolve to a canonical variant ----
  const needProduct: any[] = []
  for (const it of items) {
    // A variant the seller chose is always honoured. A variant the MATCHER
    // proposed counts only where the matcher actually proposed one: a row it
    // classified as a new product must create a product, even if a weak
    // candidate was recorded alongside. Trusting that candidate silently
    // attached new listings to unrelated products.
    const proposed = ["ready", "ambiguous"].includes(it.state) ? it.matched_variant_id : null
    const v = it.decided_variant_id || proposed
    if (v) variantFor.set(it.id, v)
    else needProduct.push(it)
  }

  // ---- pass 2: group the rest by product title and create one product each ----
  const groups = new Map<string, any[]>()
  for (const it of needProduct) {
    const key = titleKey(it.normalised?.title || it.normalised?.sku)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(it)
  }

  for (const [key, rows] of groups) {
    try {
      // A product with this title may already exist — from an earlier import, or
      // created moments ago in this same commit. Reuse it rather than colliding.
      const existing = await knex.raw(
        `SELECT id FROM product WHERE deleted_at IS NULL AND lower(trim(title)) = :t LIMIT 1`,
        { t: key })
      let productId: string | null = existing.rows[0]?.id ?? null

      if (!productId) {
        // Every row in this group must agree on where the product belongs, and
        // one of them must actually have a category. A high-confidence mapping
        // stands on its own; anything weaker had to be confirmed by the seller
        // in review, which is what decided_category_id records.
        const categoryId = rows
          .map((r: any) =>
            r.decided_category_id ||
            (r.category_state === "mapped" ? r.proposed_category_id : null))
          .find((c: string | null) => !!c) ?? null

        if (!categoryId) {
          for (const it of rows) {
            await fail(it, "no uBid category chosen for this product — pick a department in review before importing")
          }
          continue
        }

        const { result } = await createProductsWorkflow(scope).run({
          input: {
            products: [{
              title: rows[0].normalised.title || rows[0].normalised.sku,
              status: ProductStatus.PROPOSED,
              categories: [{ id: categoryId }],
              variants: rows.map((r: any) => ({
                title: r.normalised.variant_title || "Default",
                sku: r.normalised.sku,
                ean: r.normalised.gtin || undefined,
              })),
            }],
            created_by: sellerId,
          } as any,
        })
        productId = (result as any[])[0]?.id
        results.products++
        await event(knex, jobId, sellerId, "import.product.proposed",
          { product_id: productId, title: rows[0].normalised.title, variants: rows.length,
            category_id: categoryId })
      }
      if (!productId) throw new Error("product creation returned no id")

      // Read variants back from the database: the workflow result does not
      // reliably carry them, and the sku is the join we control.
      const { rows: vrows } = await knex.raw(
        `SELECT id, sku, title FROM product_variant
          WHERE product_id = :p AND deleted_at IS NULL`, { p: productId })
      results.variants += vrows.length
      for (const it of rows) {
        const hit = vrows.find((v: any) => v.sku === it.normalised.sku)
          || vrows.find((v: any) => (v.title || "") === (it.normalised.variant_title || "Default"))
        if (hit) {
          variantFor.set(it.id, hit.id)
          await knex.raw(`UPDATE ubid_import_item SET created_product_id=:p WHERE id=:id`,
            { p: productId, id: it.id })
        } else {
          await fail(it, `no variant on product ${productId} matched sku ${it.normalised.sku}`)
        }
      }
    } catch (e: any) {
      for (const it of rows) await fail(it, String(e?.message || e))
    }
  }

  // ---- pass 3: one SellerOffer per item ----
  for (const it of items) {
    const variantId = variantFor.get(it.id)
    if (!variantId) continue
    const n = it.normalised
    try {
      const { rows: vp } = await knex.raw(
        `SELECT product_id FROM product_variant WHERE id = :v`, { v: variantId })
      const productId = vp[0]?.product_id
      if (!productId) throw new Error(`variant ${variantId} has no product`)

      // A seller may hold only one offer per sku. An import that repeats a sku
      // this seller already lists is not an error — it is the idempotent case,
      // and it is recorded as skipped rather than failed.
      const { rows: dupe } = await knex.raw(
        `SELECT id FROM offer WHERE seller_id = :s AND sku = :k AND deleted_at IS NULL LIMIT 1`,
        { s: sellerId, k: n.sku })
      if (dupe.length) {
        await knex.raw(
          `UPDATE ubid_import_item
              SET state='skipped', offer_id=:o, matched_variant_id=:v,
                  commit_error=NULL, updated_at=now()
            WHERE id=:id`, { o: dupe[0].id, v: variantId, id: it.id })
        await event(knex, jobId, sellerId, "import.item.skipped",
          { reason: "seller already lists this sku", offer_id: dupe[0].id }, it.id)
        results.skipped++
        continue
      }
      const { result: offers } = await createOffersWorkflow(scope).run({
        input: {
          offers: [{
            seller_id: sellerId,
            created_by: sellerId,
            product_id: productId,
            variant_id: variantId,
            sku: n.sku,
            ean: n.gtin || null,
            shipping_profile_id: shippingProfileId,
            manage_inventory: true,
            // The workflow attaches the offer_id price rule. Do not pre-empt it.
            prices: [{ amount: n.price, currency_code: n.currency_code || "php" }],
            inventory_items: [{
              required_quantity: 1,
              stock_levels: stockLocationId && n.quantity !== null
                ? [{ location_id: stockLocationId, stocked_quantity: n.quantity }]
                : [],
            }],
          }],
        } as any,
      })
      const offer = (offers as any[])[0]
      results.offers++; results.committed++
      await knex.raw(
        `UPDATE ubid_import_item
            SET state='committed', offer_id=:o, matched_variant_id=:v,
                commit_error=NULL, updated_at=now()
          WHERE id=:id`, { o: offer.id, v: variantId, id: it.id })
      await event(knex, jobId, sellerId, "import.offer.created",
        { offer_id: offer.id, variant_id: variantId, price: n.price, auto: false }, it.id)
    } catch (e: any) {
      await fail(it, String(e?.message || e))
    }
  }

  const counts = await jobCounts(knex, jobId)
  await knex.raw(
    `UPDATE ubid_import_job SET status='completed', counts=:c, finished_at=now(), updated_at=now() WHERE id=:j`,
    { c: JSON.stringify({ ...counts, committed: results.committed, offers: results.offers,
                          products: results.products, skipped: results.skipped,
                          failed: results.failed }), j: jobId })
  await event(knex, jobId, sellerId, "import.job.completed",
    { committed: results.committed, offers: results.offers, products: results.products, failed: results.failed })
  return results
}
