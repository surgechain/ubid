import {
  awaitBulk, BULK_PRODUCTS_QUERY, fetchJsonl, ShopifyAuthError, startBulkQuery,
  shopInfo, type ShopifyCreds,
} from "./client"
import { rowsFromJsonl } from "./normalise"
import { applyRow, markSourceDeleted } from "./sync"
import { credsFor, setSyncState, touchSynced } from "./sources"

/**
 * Reconciliation is what makes the connector honest.
 *
 * A webhook is a hint. Deliveries are at-least-once, arrive out of order, and
 * are sometimes not delivered at all — so a system that only listens to
 * webhooks drifts silently and looks fine while doing it. Reconciliation is the
 * pass that notices: an incremental sweep for freshness, and a full sweep whose
 * set difference against the source links is the only way a deletion Shopify
 * never told us about is ever detected.
 */

export interface ReconcileResult {
  mode: "incremental" | "full"
  fetched: number
  unchanged: number
  updated: number
  pinned: number
  price_required: number
  new_pending_review: number
  deleted: number
  errors: string[]
}

const empty = (mode: ReconcileResult["mode"]): ReconcileResult => ({
  mode, fetched: 0, unchanged: 0, updated: 0, pinned: 0,
  price_required: 0, new_pending_review: 0, deleted: 0, errors: [],
})

export const bulkFetchRows = async (creds: ShopifyCreds, filter: string) => {
  await startBulkQuery(creds, BULK_PRODUCTS_QUERY(filter))
  const op = await awaitBulk(creds)
  if (op.status !== "COMPLETED") {
    throw new Error(`bulk query ended ${op.status}${op.errorCode ? ` (${op.errorCode})` : ""}`)
  }
  if (!op.url) return []
  return rowsFromJsonl(await fetchJsonl(op.url))
}

export const reconcileSource = async (
  scope: any, knex: any, source: any,
  { mode = "full", since }: { mode?: "incremental" | "full"; since?: string | null } = {}
): Promise<ReconcileResult> => {
  const out = empty(mode)
  const creds = await credsFor(knex, source)
  if (!creds) {
    await setSyncState(knex, source.id, "REAUTH_REQUIRED", "no usable credential for this store")
    out.errors.push("no credential")
    return out
  }

  let rows: Awaited<ReturnType<typeof bulkFetchRows>> = []
  let currency = "php"
  try {
    const filter = mode === "incremental" && since
      ? `(query: "updated_at:>'${new Date(since).toISOString()}'")`
      : ""
    rows = await bulkFetchRows(creds, filter)
    currency = (await shopInfo(creds)).currencyCode
  } catch (e: any) {
    // A revoked token is the seller's to fix; anything else is ours. Collapsing
    // the two into one state is how a connector ends up silently dead.
    if (e instanceof ShopifyAuthError) {
      await setSyncState(knex, source.id, "REAUTH_REQUIRED", e.message)
    } else {
      await setSyncState(knex, source.id, "SYNC_ERROR", String(e?.message || e))
    }
    out.errors.push(String(e?.message || e))
    return out
  }

  out.fetched = rows.length
  const seen = new Set<string>()

  for (const row of rows) {
    seen.add(row.variant.id)
    try {
      const r = await applyRow(scope, knex, { source, row, shopCurrency: currency })
      if (r.outcome === "unchanged") out.unchanged++
      else if (r.outcome === "pinned") out.pinned++
      else if (r.outcome === "price_required_php") out.price_required++
      else if (r.outcome === "linked_new") out.new_pending_review++
      else if (r.outcome !== "no_offer") out.updated++
    } catch (e: any) {
      out.errors.push(`${row.variant.id}: ${String(e?.message || e).slice(0, 160)}`)
    }
  }

  // The set difference. Only a full sweep can do this: an incremental one sees
  // only what changed, and a deleted product changes nothing it can observe.
  if (mode === "full") {
    const { rows: links } = await knex.raw(
      `SELECT * FROM ubid_source_link
        WHERE source_id=:s AND sync_status IN ('linked','conflict','pending_review')
          AND external_variant_id IS NOT NULL`, { s: source.id })
    for (const l of links) {
      if (seen.has(l.external_variant_id)) continue
      await markSourceDeleted(scope, knex, l, "no longer present in the Shopify catalogue")
      out.deleted++
    }
  }

  await touchSynced(knex, source.id)
  if (mode === "full") {
    await knex.raw(
      `UPDATE ubid_import_source SET last_reconciled_at=now() WHERE id=:id`, { id: source.id })
  }
  if (!out.errors.length && source.sync_state !== "ACTIVE") {
    await setSyncState(knex, source.id, "ACTIVE", null)
  }
  return out
}
