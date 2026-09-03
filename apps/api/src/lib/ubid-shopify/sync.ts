import { event } from "../ubid-import/repo"
import {
  findLink, isPinned, pinOverride, setApplied, setHash, setLinkStatus, upsertLink,
  type SourceLink,
} from "./links"
import { normaliseRow, sourceHash, type ShopifyRow } from "./normalise"
import { readOfferPhpPrice, readOfferStock, setOfferPhpPrice, setOfferStock } from "./offer-writes"

/**
 * Ongoing synchronisation: Shopify → uBid, one variant at a time.
 *
 * What it may change is deliberately narrow. Shopify owns the source price and
 * the source stock of the offer it produced (ruling 6). It does not own the
 * canonical product, the department, or anything another seller can see — a
 * canonical product is shared, so one merchant renaming their listing must not
 * rewrite what every other seller is trading against.
 */

export type ApplyOutcome =
  | "unchanged" | "price_updated" | "stock_updated" | "price_and_stock_updated"
  | "price_required_php" | "pinned" | "no_offer" | "linked_new"

export interface ApplyResult {
  outcome: ApplyOutcome
  detail: Record<string, unknown>
}

/**
 * Bind a committed import item to its Shopify origin. Called once the existing
 * commit engine has produced the offer — the connector never creates offers.
 */
export const linkCommittedItems = async (knex: any, jobId: string) => {
  const { rows } = await knex.raw(
    `SELECT i.*, j.source_id
       FROM ubid_import_item i JOIN ubid_import_job j ON j.id = i.job_id
      WHERE i.job_id = :j AND j.source_id IS NOT NULL
        AND i.external_id IS NOT NULL
        AND i.state IN ('committed','skipped') AND i.offer_id IS NOT NULL`,
    { j: jobId })

  let linked = 0
  for (const it of rows) {
    const { rows: o } = await knex.raw(
      `SELECT id, variant_id, product_id FROM offer WHERE id = :o AND deleted_at IS NULL`,
      { o: it.offer_id })
    if (!o.length) continue
    const stock = await readOfferStock(knex, it.offer_id)
    const php = await readOfferPhpPrice(knex, it.offer_id)
    await upsertLink(knex, {
      source_id: it.source_id,
      seller_id: it.seller_id,
      external_product_id: it.external_product_id,
      external_variant_id: it.external_id,
      external_inventory_item_id: it.raw?.variant?.inventoryItem?.id ?? null,
      canonical_product_id: o[0].product_id,
      variant_id: o[0].variant_id,
      seller_offer_id: it.offer_id,
      last_source_hash: it.content_hash,
      sync_status: "linked",
      applied: { price: php, quantity: stock[0]?.stocked_quantity ?? null },
    })
    linked++
  }
  return linked
}

/**
 * Apply one freshly fetched Shopify row to whatever uBid has for it.
 *
 * The row must come from a GraphQL read, never from a webhook payload: a
 * delivery is a hint that something changed, and deliveries arrive out of order.
 */
export const applyRow = async (
  scope: any, knex: any,
  { source, row, shopCurrency, jobId }:
  { source: any; row: ShopifyRow; shopCurrency: string; jobId?: string }
): Promise<ApplyResult> => {
  const n = normaliseRow(row, shopCurrency)
  const hash = sourceHash(n)
  const link = await findLink(knex, source.id, n.external_variant_id)

  // Unknown variant: uBid has never seen it, so it is new inventory and needs a
  // seller's review. Synchronisation never publishes something nobody approved.
  if (!link || !link.seller_offer_id) {
    await upsertLink(knex, {
      source_id: source.id, seller_id: source.seller_id,
      external_product_id: n.external_product_id,
      external_variant_id: n.external_variant_id,
      external_inventory_item_id: n.external_inventory_item_id,
      last_source_hash: null,
      sync_status: "pending_review",
    })
    return { outcome: "linked_new", detail: { variant: n.external_variant_id } }
  }

  // Keep the inventory-item id current: it is how an inventory_levels webhook,
  // which names no variant, finds its way back to this offer.
  if (n.external_inventory_item_id && !link.external_inventory_item_id) {
    await upsertLink(knex, {
      source_id: source.id, seller_id: source.seller_id,
      external_variant_id: n.external_variant_id,
      external_inventory_item_id: n.external_inventory_item_id,
      sync_status: link.sync_status,
    })
  }

  const { rows: offerRows } = await knex.raw(
    `SELECT id FROM offer WHERE id=:o AND deleted_at IS NULL`, { o: link.seller_offer_id })
  if (!offerRows.length) {
    await setLinkStatus(knex, link.id, "unlinked", "the uBid offer no longer exists")
    return { outcome: "no_offer", detail: { offer_id: link.seller_offer_id } }
  }

  if (link.last_source_hash === hash) {
    await setHash(knex, link.id, hash)
    return { outcome: "unchanged", detail: {} }
  }

  const detail: Record<string, unknown> = {}
  let priceChanged = false
  let stockChanged = false

  // ---- price -------------------------------------------------------------
  if (n.price_state === "required_php") {
    // Ruling 8. A shop that stopped quoting PHP does not get a converted price;
    // the offer keeps the price the seller set and the link says why.
    await setLinkStatus(knex, link.id, "conflict",
      `source price is in ${n.source_currency.toUpperCase()}; a PHP price must be set on uBid`)
    detail.price = { skipped: "source is not PHP", source_currency: n.source_currency }
  } else if (isPinned(link, "price")) {
    detail.price = { skipped: "pinned on uBid", pinned: link.overrides.price }
  } else if (n.normalised.price !== null) {
    const current = await readOfferPhpPrice(knex, link.seller_offer_id)
    const lastApplied = link.applied?.price
    // A price only moves when a person moves it. If uBid's price is not the one
    // this connector last wrote, a seller changed it here — that is an intent,
    // and ruling 6 says an intent is pinned, never quietly erased.
    if (current !== null && lastApplied !== null && lastApplied !== undefined
        && Number(current) !== Number(lastApplied)) {
      await pinOverride(knex, link.id, "price", current, "detected", null)
      detail.price = { skipped: "changed on uBid since the last sync; pinned", uBid: current }
    } else if (current === null || Number(current) !== Number(n.normalised.price)) {
      await setOfferPhpPrice(scope, knex, link.seller_offer_id, n.normalised.price)
      await setApplied(knex, link.id, { price: n.normalised.price })
      priceChanged = true
      detail.price = { from: current, to: n.normalised.price }
    }
  }

  // ---- stock -------------------------------------------------------------
  // Deliberately no drift detection here. Stock moves because things sell, and
  // treating a sale as a seller's edit would pin inventory forever.
  if (isPinned(link, "quantity")) {
    detail.quantity = { skipped: "pinned on uBid", pinned: link.overrides.quantity }
  } else if (n.normalised.quantity !== null) {
    const levels = await readOfferStock(knex, link.seller_offer_id)
    const current = levels[0]?.stocked_quantity ?? null
    if (current === null || current !== n.normalised.quantity) {
      const touched = await setOfferStock(scope, knex, link.seller_offer_id, n.normalised.quantity)
      if (touched) {
        await setApplied(knex, link.id, { quantity: n.normalised.quantity })
        stockChanged = true
        detail.quantity = { from: current, to: n.normalised.quantity }
      }
    }
  }

  await setHash(knex, link.id, hash)
  if (n.price_state !== "required_php" && link.sync_status !== "linked") {
    await setLinkStatus(knex, link.id, "linked", null)
  }
  if (jobId) {
    await event(knex, jobId, source.seller_id, "shopify.variant.synced",
      { variant: n.external_variant_id, ...detail })
  }

  const outcome: ApplyOutcome =
    n.price_state === "required_php" ? "price_required_php"
    : priceChanged && stockChanged ? "price_and_stock_updated"
    : priceChanged ? "price_updated"
    : stockChanged ? "stock_updated"
    : (detail.price as any)?.skipped || (detail.quantity as any)?.skipped ? "pinned"
    : "unchanged"

  return { outcome, detail }
}

/**
 * Ruling 7. A merchant tidying their own store must not be able to remove a
 * product from uBid for everyone: the canonical product and every other
 * seller's offer survive, and only this seller's listing stops selling.
 *
 * Deactivation is stock-zero rather than deletion, because it is reversible —
 * a merchant who un-archives a product should get their listing back, not a
 * tombstone.
 */
export const markSourceDeleted = async (
  scope: any, knex: any, link: SourceLink, reason: string
) => {
  if (link.seller_offer_id) {
    const { rows } = await knex.raw(
      `SELECT id FROM offer WHERE id=:o AND deleted_at IS NULL`, { o: link.seller_offer_id })
    if (rows.length) {
      await setOfferStock(scope, knex, link.seller_offer_id, 0)
      await knex.raw(
        `UPDATE offer
            SET metadata = COALESCE(metadata,'{}'::jsonb) || :m::jsonb, updated_at = now()
          WHERE id = :o`,
        { m: JSON.stringify({ ubid_source_deleted: true, ubid_source_deleted_reason: reason }),
          o: link.seller_offer_id })
    }
  }
  await setLinkStatus(knex, link.id, "source_deleted", reason)
}

export const deletedByExternalProduct = async (
  scope: any, knex: any, sourceId: string, externalProductId: string, reason: string
) => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_source_link
      WHERE source_id=:s AND external_product_id=:p AND sync_status <> 'source_deleted'`,
    { s: sourceId, p: externalProductId })
  for (const l of rows) await markSourceDeleted(scope, knex, l, reason)
  return rows.length
}
