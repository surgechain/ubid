-- Canonical category mapping for imports (ADR-003 compatibility fix).
--
-- The importer parsed normalised.category and never used it, so every imported
-- product landed outside uBid's browse taxonomy. These tables give an external
-- category a canonical destination, and give a seller's confirmation a memory.

CREATE TABLE IF NOT EXISTS ubid_category_map (
  id            text PRIMARY KEY,
  source_kind   text NOT NULL,
  -- NULL means a marketplace-wide default. A row with a seller_id is that
  -- seller's own override and is invisible to every other seller.
  seller_id     text,
  external_key  text NOT NULL,
  category_id   text NOT NULL,
  confidence    numeric NOT NULL DEFAULT 1,
  decided_by    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- One mapping per (source, seller, external category). Re-importing the same
-- catalogue updates the row it already has instead of accumulating duplicates.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ubid_category_map
  ON ubid_category_map (source_kind, COALESCE(seller_id, ''), external_key);
CREATE INDEX IF NOT EXISTS idx_ubid_category_map_seller
  ON ubid_category_map (seller_id) WHERE seller_id IS NOT NULL;

ALTER TABLE ubid_import_item
  ADD COLUMN IF NOT EXISTS category_state       text,
  ADD COLUMN IF NOT EXISTS category_external    text,
  ADD COLUMN IF NOT EXISTS proposed_category_id text,
  ADD COLUMN IF NOT EXISTS category_confidence  numeric,
  ADD COLUMN IF NOT EXISTS category_method      text,
  ADD COLUMN IF NOT EXISTS category_evidence    jsonb,
  ADD COLUMN IF NOT EXISTS decided_category_id  text;
