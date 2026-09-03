import crypto from "crypto"
import { getSecret, dropSecret } from "./secrets"

/**
 * The connection itself: its state machine, its credential reference, and what
 * happens to it when a merchant walks away.
 */

const id = (p: string) => `${p}_${crypto.randomBytes(12).toString("hex")}`

export type SyncState =
  | "CONNECTED" | "INITIAL_IMPORT" | "ACTIVE" | "SYNC_ERROR" | "REAUTH_REQUIRED" | "DISCONNECTED"

export const findSourceByShop = async (knex: any, shop: string) => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_import_source
      WHERE kind='shopify' AND external_ref=:d AND deleted_at IS NULL LIMIT 1`, { d: shop })
  return rows[0] ?? null
}

export const findSource = async (knex: any, sourceId: string, sellerId?: string) => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_import_source
      WHERE id=:id AND kind='shopify' AND deleted_at IS NULL
        ${sellerId ? "AND seller_id=:s" : ""}`,
    sellerId ? { id: sourceId, s: sellerId } : { id: sourceId })
  return rows[0] ?? null
}

export const upsertSource = async (
  knex: any,
  { sellerId, shop, label, credentialsRef, scopes, apiVersion, currency, createdBy }:
  { sellerId: string; shop: string; label: string; credentialsRef: string
    scopes: string; apiVersion: string; currency: string; createdBy: string | null }
) => {
  const { rows } = await knex.raw(
    `INSERT INTO ubid_import_source
       (id, seller_id, kind, label, external_ref, credentials_ref, scopes, api_version,
        source_currency, sync_state, status, created_by, config)
     VALUES (:id,:s,'shopify',:l,:d,:cr,:sc,:av,:cu,'CONNECTED','active',:by,'{}'::jsonb)
     ON CONFLICT (kind, external_ref) WHERE deleted_at IS NULL AND external_ref IS NOT NULL
     DO UPDATE SET
       label = EXCLUDED.label, credentials_ref = EXCLUDED.credentials_ref,
       scopes = EXCLUDED.scopes, api_version = EXCLUDED.api_version,
       source_currency = EXCLUDED.source_currency, sync_state = 'CONNECTED',
       sync_detail = NULL, status='active', redacted_at = NULL, updated_at = now()
     RETURNING *`,
    { id: id("uisrc"), s: sellerId, l: label, d: shop, cr: credentialsRef,
      sc: scopes, av: apiVersion, cu: currency, by: createdBy })
  return rows[0]
}

export const setSyncState = async (
  knex: any, sourceId: string, state: SyncState, detail?: string | null
) => {
  await knex.raw(
    `UPDATE ubid_import_source SET sync_state=:st, sync_detail=:d, updated_at=now() WHERE id=:id`,
    { st: state, d: detail ?? null, id: sourceId })
}

export const touchSynced = async (knex: any, sourceId: string) => {
  await knex.raw(
    `UPDATE ubid_import_source SET last_synced_at=now(), updated_at=now() WHERE id=:id`,
    { id: sourceId })
}

export const credsFor = async (knex: any, source: any) => {
  const token = await getSecret(knex, source.credentials_ref)
  if (!token) return null
  return { shop: source.external_ref as string, token }
}

/**
 * Uninstall (ruling 7): stop synchronising, dispose of the credential, keep the
 * catalogue. Nothing a buyer or another seller can see changes.
 */
export const disconnect = async (knex: any, source: any, reason: string) => {
  await dropSecret(knex, source.credentials_ref)
  await knex.raw(
    `UPDATE ubid_import_source
        SET sync_state='DISCONNECTED', sync_detail=:d, credentials_ref=NULL,
            status='disconnected', updated_at=now()
      WHERE id=:id`,
    { d: reason, id: source.id })
  await knex.raw(
    `UPDATE ubid_source_link SET sync_status='unlinked', updated_at=now()
      WHERE source_id=:id AND sync_status NOT IN ('source_deleted')`,
    { id: source.id })
}

/**
 * `shop/redact`, which arrives 48 hours after an uninstall and obliges uBid to
 * erase the store's data within 30 days.
 *
 * This is where the owner's ruling becomes code: Shopify-side material is
 * erased — the credential, the raw payloads, the external identifiers, the
 * webhook receipts — and uBid-native records are untouched. The links survive
 * with their external columns emptied, so uBid can still say "this offer came
 * from a store that has since left" without being able to say which store.
 *
 * Nothing here cascades into a canonical product, another seller's offer, or an
 * order. Compliance is not a reason to damage the marketplace.
 */
export const redact = async (knex: any, source: any) => {
  await dropSecret(knex, source.credentials_ref)

  const { rows: jobs } = await knex.raw(
    `SELECT id FROM ubid_import_job WHERE source_id = :id`, { id: source.id })
  const jobIds = jobs.map((j: any) => j.id)

  if (jobIds.length) {
    // The raw Shopify payload is the store's data. The normalised row is uBid's
    // own record of what it decided, and stays.
    await knex.raw(
      `UPDATE ubid_import_item
          SET raw = '{}'::jsonb, external_id = NULL, external_product_id = NULL,
              updated_at = now()
        WHERE job_id = ANY(:j)`, { j: jobIds })
  }

  await knex.raw(
    `UPDATE ubid_source_link
        SET external_product_id = NULL, external_variant_id = NULL,
            external_inventory_item_id = NULL, last_source_hash = NULL,
            sync_status = 'unlinked', updated_at = now()
      WHERE source_id = :id`, { id: source.id })

  await knex.raw(`DELETE FROM ubid_webhook_event WHERE source_id = :id`, { id: source.id })

  await knex.raw(
    `UPDATE ubid_import_source
        SET credentials_ref = NULL, external_ref = NULL, label = 'Removed Shopify store',
            config = '{}'::jsonb, sync_state = 'DISCONNECTED', status = 'redacted',
            sync_detail = 'redacted at the store owner''s request',
            redacted_at = now(), updated_at = now()
      WHERE id = :id`, { id: source.id })
}
