-- ---------------------------------------------------------------------------
-- uBid Shopify connector (Phase 2A, ADR-004 rev 2)
--
-- The connector is an ingestion adapter, not a second importer: everything here
-- either feeds the existing pipeline or records the durable state that ongoing
-- synchronisation needs. No table here participates in the money path.
--
-- The separation the owner ruled on is structural, not procedural: Shopify-side
-- material lives in ubid_secret, ubid_import_source and the external_* columns
-- of ubid_source_link, and can all be erased without touching a canonical
-- product, another seller's offer, or an order.
-- ---------------------------------------------------------------------------

-- --- secret store ----------------------------------------------------------
-- Access tokens are encrypted at rest (AES-256-GCM) and referenced from
-- ubid_import_source.credentials_ref. A token never appears in an import table,
-- a job payload, a log line or anything a browser can read.
CREATE TABLE IF NOT EXISTS ubid_secret (
  id            text PRIMARY KEY,
  kind          text NOT NULL,
  seller_id     text,
  ciphertext    text NOT NULL,
  iv            text NOT NULL,
  tag           text NOT NULL,
  key_version   integer NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz
);
CREATE INDEX IF NOT EXISTS idx_ubid_secret_seller ON ubid_secret(seller_id) WHERE deleted_at IS NULL;

-- --- source: connection state ----------------------------------------------
ALTER TABLE ubid_import_source
  ADD COLUMN IF NOT EXISTS external_ref        text,
  ADD COLUMN IF NOT EXISTS sync_state          text NOT NULL DEFAULT 'CONNECTED',
  ADD COLUMN IF NOT EXISTS sync_detail         text,
  ADD COLUMN IF NOT EXISTS scopes              text,
  ADD COLUMN IF NOT EXISTS api_version         text,
  ADD COLUMN IF NOT EXISTS source_currency     text,
  ADD COLUMN IF NOT EXISTS last_synced_at      timestamptz,
  ADD COLUMN IF NOT EXISTS last_reconciled_at  timestamptz,
  ADD COLUMN IF NOT EXISTS redacted_at         timestamptz;

DO $$ BEGIN
  ALTER TABLE ubid_import_source ADD CONSTRAINT chk_ubid_source_sync_state
    CHECK (sync_state IN ('CONNECTED','INITIAL_IMPORT','ACTIVE','SYNC_ERROR','REAUTH_REQUIRED','DISCONNECTED'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- One live connection per shop. A shop that reconnects reuses its row rather
-- than creating a second source that would re-import the same catalogue.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ubid_import_source_external
  ON ubid_import_source(kind, external_ref)
  WHERE deleted_at IS NULL AND external_ref IS NOT NULL;

-- --- job: connector lifecycle ----------------------------------------------
ALTER TABLE ubid_import_job DROP CONSTRAINT IF EXISTS ubid_import_job_status_check;
ALTER TABLE ubid_import_job ADD CONSTRAINT ubid_import_job_status_check
  CHECK (status IN ('received','queued','fetching','validating','normalizing','matching',
                    'awaiting_review','committing','completed','partial_failure','failed','cancelled'));

-- --- durable source link ---------------------------------------------------
-- The per-job ImportItem cannot answer "is this variant new or changed?" across
-- synchronisation cycles. This can, and it is the only place external ids are
-- kept once an import has been committed.
CREATE TABLE IF NOT EXISTS ubid_source_link (
  id                       text PRIMARY KEY,
  source_id                text NOT NULL REFERENCES ubid_import_source(id),
  seller_id                text NOT NULL,
  external_product_id      text,
  external_variant_id      text,
  external_inventory_item_id text,
  canonical_product_id     text,
  variant_id               text,
  seller_offer_id          text,
  last_source_hash         text,
  last_synced_at           timestamptz,
  sync_status              text NOT NULL DEFAULT 'pending_review'
                           CHECK (sync_status IN ('pending_review','linked','conflict','source_deleted','unlinked')),
  -- Fields a seller pinned by editing them on uBid (ruling 6). Each entry
  -- records the pinned value and when, which is what makes "use the Shopify
  -- value again" a real, reversible action rather than a second guess.
  overrides                jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- What uBid last wrote from the source. Comparing it to the live offer is how
  -- a seller's edit made outside the connector is noticed rather than erased.
  applied                  jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_error               text,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ubid_source_link_external
  ON ubid_source_link(source_id, external_variant_id) WHERE external_variant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ubid_source_link_offer  ON ubid_source_link(seller_offer_id);
CREATE INDEX IF NOT EXISTS idx_ubid_source_link_status ON ubid_source_link(source_id, sync_status);
CREATE INDEX IF NOT EXISTS idx_ubid_source_link_inv    ON ubid_source_link(external_inventory_item_id)
  WHERE external_inventory_item_id IS NOT NULL;

-- --- webhook receipts ------------------------------------------------------
-- Deliveries are at-least-once and arrive out of order. The id is Shopify's
-- own X-Shopify-Webhook-Id, so a redelivery collides with its first receipt
-- and is answered 200 without being acted on twice.
CREATE TABLE IF NOT EXISTS ubid_webhook_event (
  id            text PRIMARY KEY,
  source_id     text,
  shop_domain   text,
  topic         text NOT NULL,
  payload       jsonb,
  status        text NOT NULL DEFAULT 'received',
  detail        text,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz
);
CREATE INDEX IF NOT EXISTS idx_ubid_webhook_event_shop ON ubid_webhook_event(shop_domain, received_at DESC);

-- --- OAuth state -----------------------------------------------------------
-- Single-use, short-lived, and the only thing that carries the seller's
-- identity across Shopify's redirect. The callback is a public endpoint, so
-- authority comes from this row, never from a session cookie.
CREATE TABLE IF NOT EXISTS ubid_oauth_state (
  id            text PRIMARY KEY,
  state_hash    text NOT NULL UNIQUE,
  seller_id     text NOT NULL,
  shop_domain   text NOT NULL,
  created_by    text,
  return_to     text,
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- --- item: connector staging ----------------------------------------------
ALTER TABLE ubid_import_item
  ADD COLUMN IF NOT EXISTS source_id        text,
  ADD COLUMN IF NOT EXISTS price_state      text,
  ADD COLUMN IF NOT EXISTS source_price     numeric,
  ADD COLUMN IF NOT EXISTS source_currency  text,
  ADD COLUMN IF NOT EXISTS external_product_id text;

-- Idempotency for connector rows only. A CSV job carries no source_id, so the
-- frozen CSV path keeps exactly the behaviour it was refrozen with.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ubid_import_item_job_external
  ON ubid_import_item(job_id, external_id)
  WHERE external_id IS NOT NULL AND source_id IS NOT NULL;
