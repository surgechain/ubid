-- ---------------------------------------------------------------------------
-- uBid import pipeline — Golden Slice schema
--
-- Lives beside Mercur core, never inside it. Tables are prefixed ubid_ so the
-- boundary with Medusa/Mercur tables is obvious at a glance and a future move
-- into a proper Medusa module is a rename, not an archaeology exercise.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ubid_import_source (
  id                text PRIMARY KEY,
  seller_id         text NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('csv','shopify','woo','feed','scan')),
  label             text,
  config            jsonb NOT NULL DEFAULT '{}'::jsonb,
  credentials_ref   text,                      -- pointer to secret storage, never a secret
  status            text NOT NULL DEFAULT 'active',
  created_by        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  deleted_at        timestamptz
);
CREATE INDEX IF NOT EXISTS idx_ubid_import_source_seller ON ubid_import_source(seller_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS ubid_import_job (
  id                text PRIMARY KEY,
  source_id         text REFERENCES ubid_import_source(id),
  seller_id         text NOT NULL,
  status            text NOT NULL DEFAULT 'received'
                    CHECK (status IN ('received','validating','matching','awaiting_review','committing','completed','failed','cancelled')),
  filename          text,
  dry_run           boolean NOT NULL DEFAULT false,
  counts            jsonb NOT NULL DEFAULT '{}'::jsonb,
  error             text,
  created_by        text,
  started_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ubid_import_job_seller ON ubid_import_job(seller_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ubid_import_item (
  id                text PRIMARY KEY,
  job_id            text NOT NULL REFERENCES ubid_import_job(id) ON DELETE CASCADE,
  seller_id         text NOT NULL,
  row_number        integer,
  external_id       text,                      -- idempotency key within (seller, source)
  content_hash      text,                      -- skip unchanged rows on re-import
  raw               jsonb NOT NULL,            -- exactly what the source gave us
  normalised        jsonb,
  gtin              text,
  sku               text,
  brand             text,

  state             text NOT NULL DEFAULT 'pending'
                    CHECK (state IN ('pending','ready','ambiguous','new_product','invalid','committed','skipped','rejected')),
  invalid_reasons   jsonb,

  -- shadow-mode matcher output. Never auto-publishes in the Golden Slice.
  match_state       text CHECK (match_state IN ('PROPOSED_MATCH','AMBIGUOUS','PROPOSED_NEW','INVALID')),
  match_confidence  numeric(4,3),
  match_method      text,
  candidate_ids     jsonb,
  match_evidence    jsonb,

  -- human decision, which is what actually authorises a commit here
  decision          text CHECK (decision IN ('accept','reject','relink')),
  decided_variant_id text,
  decided_by        text,
  decided_at        timestamptz,

  matched_variant_id text,
  created_product_id text,
  offer_id          text,
  commit_error      text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ubid_import_item_job   ON ubid_import_item(job_id, state);
CREATE INDEX IF NOT EXISTS idx_ubid_import_item_ext   ON ubid_import_item(seller_id, external_id);
CREATE INDEX IF NOT EXISTS idx_ubid_import_item_hash  ON ubid_import_item(seller_id, content_hash);

CREATE TABLE IF NOT EXISTS ubid_import_event (
  id                text PRIMARY KEY,
  job_id            text NOT NULL,
  item_id           text,
  seller_id         text NOT NULL,
  type              text NOT NULL,
  payload           jsonb NOT NULL DEFAULT '{}'::jsonb,
  at                timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ubid_import_event_job ON ubid_import_event(job_id, at);
