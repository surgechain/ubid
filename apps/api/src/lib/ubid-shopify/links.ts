import crypto from "crypto"

/**
 * The durable link between a Shopify variant and what uBid made of it.
 *
 * An ImportItem answers "what happened in that job". This answers "what is this
 * variant, now" — which is the question every synchronisation cycle asks and
 * the one the per-job row could never answer.
 */

const id = (p: string) => `${p}_${crypto.randomBytes(12).toString("hex")}`

export interface SourceLink {
  id: string
  source_id: string
  seller_id: string
  external_product_id: string | null
  external_variant_id: string | null
  external_inventory_item_id: string | null
  canonical_product_id: string | null
  variant_id: string | null
  seller_offer_id: string | null
  last_source_hash: string | null
  last_synced_at: string | null
  sync_status: string
  overrides: Record<string, any>
  applied: Record<string, any>
}

export const findLink = async (
  knex: any, sourceId: string, externalVariantId: string
): Promise<SourceLink | null> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_source_link WHERE source_id=:s AND external_variant_id=:v`,
    { s: sourceId, v: externalVariantId })
  return rows[0] ?? null
}

export const findLinkByInventoryItem = async (
  knex: any, sourceId: string, inventoryItemGid: string
): Promise<SourceLink | null> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_source_link
      WHERE source_id=:s AND external_inventory_item_id=:i LIMIT 1`,
    { s: sourceId, i: inventoryItemGid })
  return rows[0] ?? null
}

/**
 * Upsert on (source_id, external_variant_id) — the uniqueness the database
 * enforces, so a concurrent webhook and reconciliation cannot produce two links
 * for one variant.
 */
export const upsertLink = async (
  knex: any,
  l: Partial<SourceLink> & { source_id: string; seller_id: string; external_variant_id: string }
): Promise<SourceLink> => {
  const { rows } = await knex.raw(
    `INSERT INTO ubid_source_link
       (id, source_id, seller_id, external_product_id, external_variant_id,
        external_inventory_item_id, canonical_product_id, variant_id, seller_offer_id,
        last_source_hash, last_synced_at, sync_status, applied)
     VALUES (:id,:src,:sel,:ep,:ev,:ei,:cp,:v,:o,:h, now(), :st, :ap)
     ON CONFLICT (source_id, external_variant_id) WHERE external_variant_id IS NOT NULL DO UPDATE SET
       external_product_id = COALESCE(EXCLUDED.external_product_id, ubid_source_link.external_product_id),
       external_inventory_item_id = COALESCE(EXCLUDED.external_inventory_item_id, ubid_source_link.external_inventory_item_id),
       canonical_product_id = COALESCE(EXCLUDED.canonical_product_id, ubid_source_link.canonical_product_id),
       variant_id = COALESCE(EXCLUDED.variant_id, ubid_source_link.variant_id),
       seller_offer_id = COALESCE(EXCLUDED.seller_offer_id, ubid_source_link.seller_offer_id),
       last_source_hash = COALESCE(EXCLUDED.last_source_hash, ubid_source_link.last_source_hash),
       last_synced_at = now(),
       sync_status = EXCLUDED.sync_status,
       applied = CASE WHEN EXCLUDED.applied = '{}'::jsonb
                      THEN ubid_source_link.applied ELSE EXCLUDED.applied END,
       updated_at = now()
     RETURNING *`,
    {
      id: id("uilink"), src: l.source_id, sel: l.seller_id,
      ep: l.external_product_id ?? null, ev: l.external_variant_id,
      ei: l.external_inventory_item_id ?? null, cp: l.canonical_product_id ?? null,
      v: l.variant_id ?? null, o: l.seller_offer_id ?? null,
      h: l.last_source_hash ?? null, st: l.sync_status ?? "pending_review",
      ap: JSON.stringify(l.applied ?? {}),
    })
  return rows[0]
}

export const setLinkStatus = async (
  knex: any, linkId: string, status: string, detail?: string | null
) => {
  await knex.raw(
    `UPDATE ubid_source_link SET sync_status=:st, last_error=:d, updated_at=now() WHERE id=:id`,
    { st: status, d: detail ?? null, id: linkId })
}

export const setApplied = async (knex: any, linkId: string, applied: Record<string, any>) => {
  await knex.raw(
    `UPDATE ubid_source_link SET applied = applied || :a::jsonb, updated_at=now() WHERE id=:id`,
    { a: JSON.stringify(applied), id: linkId })
}

export const setHash = async (knex: any, linkId: string, hash: string) => {
  await knex.raw(
    `UPDATE ubid_source_link SET last_source_hash=:h, last_synced_at=now(), updated_at=now() WHERE id=:id`,
    { h: hash, id: linkId })
}

/**
 * Pin a field so synchronisation stops owning it (ruling 6). `origin` records
 * whether the seller asked for this explicitly or whether uBid noticed a change
 * it had not made — both are the seller's intent, and neither may be erased.
 */
export const pinOverride = async (
  knex: any, linkId: string, field: string,
  value: unknown, origin: "seller" | "detected", by: string | null
) => {
  const entry = { value, origin, pinned_by: by, pinned_at: new Date().toISOString() }
  await knex.raw(
    `UPDATE ubid_source_link
        SET overrides = overrides || jsonb_build_object(:f::text, :e::jsonb), updated_at=now()
      WHERE id=:id`,
    { f: field, e: JSON.stringify(entry), id: linkId })
}

/** "Use the Shopify value again." Reversible by construction. */
export const releaseOverride = async (knex: any, linkId: string, field: string) => {
  await knex.raw(
    `UPDATE ubid_source_link SET overrides = overrides - :f::text, updated_at=now() WHERE id=:id`,
    { f: field, id: linkId })
}

export const isPinned = (link: SourceLink, field: string): boolean =>
  !!(link.overrides && Object.prototype.hasOwnProperty.call(link.overrides, field))
