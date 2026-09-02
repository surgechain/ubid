import crypto from "crypto"

export const id = (p: string) => `${p}_${crypto.randomBytes(12).toString("hex")}`

/** Matcher lookups. All read-only, all scoped so a seller can only ever see
 *  canonical catalogue data plus their own SKU history. */
export const makeDeps = (knex: any) => ({
  byGtin: async (gtin: string) => {
    const { rows } = await knex.raw(
      `SELECT DISTINCT v.id AS variant_id, v.product_id, 'variant' AS source
         FROM product_variant v
        WHERE v.deleted_at IS NULL AND (v.ean = :g OR v.upc = :g OR v.barcode = :g)
        UNION
       SELECT DISTINCT o.variant_id, o.product_id, 'offer' AS source
         FROM offer o
        WHERE o.deleted_at IS NULL AND (o.ean = :g OR o.upc = :g)`,
      { g: gtin }
    )
    return rows
  },
  bySellerSku: async (sellerId: string, sku: string) => {
    const { rows } = await knex.raw(
      `SELECT DISTINCT o.variant_id, o.product_id
         FROM offer o
        WHERE o.deleted_at IS NULL AND o.seller_id = :s AND o.sku = :k`,
      { s: sellerId, k: sku }
    )
    return rows
  },
  byTitle: async (title: string) => {
    const first = title.split(/\s+/).filter((t) => t.length > 2).slice(0, 3)
    if (!first.length) return []
    const { rows } = await knex.raw(
      `SELECT v.id AS variant_id, v.product_id, p.title, v.title AS variant_title
         FROM product p
         JOIN product_variant v ON v.product_id = p.id AND v.deleted_at IS NULL
        WHERE p.deleted_at IS NULL
          AND (${first.map((_, i) => `p.title ILIKE :t${i}`).join(" OR ")})
        LIMIT 60`,
      Object.fromEntries(first.map((t, i) => [`t${i}`, `%${t}%`]))
    )
    return rows
  },
})

export const event = async (
  knex: any, jobId: string, sellerId: string, type: string,
  payload: Record<string, unknown> = {}, itemId?: string
) => {
  await knex.raw(
    `INSERT INTO ubid_import_event (id, job_id, item_id, seller_id, type, payload)
     VALUES (:id, :job, :item, :seller, :type, :payload)`,
    { id: id("uievt"), job: jobId, item: itemId ?? null, seller: sellerId, type, payload: JSON.stringify(payload) }
  )
}

export const jobCounts = async (knex: any, jobId: string) => {
  const { rows } = await knex.raw(
    `SELECT state, count(*)::int AS n FROM ubid_import_item WHERE job_id = :j GROUP BY state`,
    { j: jobId }
  )
  const counts: Record<string, number> = {}
  rows.forEach((r: any) => { counts[r.state] = r.n })
  counts.total = rows.reduce((a: number, r: any) => a + r.n, 0)
  return counts
}
