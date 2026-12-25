-- F-30 · Seller isolation for variant measurements.
--
-- ubid_variant_shipping was keyed on variant_id alone, and
-- POST /vendor/shipping/variants read the seller id only to require the header
-- and stamp source_ref. 193 of 250 live variants are offered by 2-5 sellers,
-- so any seller could overwrite any other seller's measurements for a shared
-- variant — and source_ref recorded the overwriter as the author.
--
-- The measurement belongs to the seller, not to the variant: two sellers ship
-- the same shoe in different boxes, and the parcel a carrier rates is the one
-- that seller actually packs. Per-seller is the correct grain, not a
-- concession to the defect.
--
-- Safe to re-key: the table holds 0 rows. No data migration is possible or
-- needed, and none is attempted.

BEGIN;

ALTER TABLE ubid_variant_shipping
  ADD COLUMN IF NOT EXISTS seller_id text;

-- Refuse to run if rows ever appear without a seller — better a failed
-- migration than a silent backfill inventing an owner for a measurement.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM ubid_variant_shipping WHERE seller_id IS NULL) THEN
    RAISE EXCEPTION
      'ubid_variant_shipping has rows with no seller_id; a measurement cannot be assigned an owner by guess';
  END IF;
END $$;

ALTER TABLE ubid_variant_shipping
  ALTER COLUMN seller_id SET NOT NULL;

ALTER TABLE ubid_variant_shipping
  DROP CONSTRAINT IF EXISTS ubid_variant_shipping_pkey;

ALTER TABLE ubid_variant_shipping
  ADD CONSTRAINT ubid_variant_shipping_pkey PRIMARY KEY (seller_id, variant_id);

-- Reads are "this seller's worklist" and "who has measured this variant".
CREATE INDEX IF NOT EXISTS ubid_vs_seller_idx  ON ubid_variant_shipping (seller_id);
CREATE INDEX IF NOT EXISTS ubid_vs_variant_idx ON ubid_variant_shipping (variant_id);

-- source_ref named the writer but nothing tied it to the owning row, so a
-- cross-seller write looked identical to a legitimate one in the audit trail.
ALTER TABLE ubid_variant_shipping
  DROP CONSTRAINT IF EXISTS ubid_vs_seller_source_ref_ck;
ALTER TABLE ubid_variant_shipping
  ADD CONSTRAINT ubid_vs_seller_source_ref_ck CHECK (
    source <> 'SELLER' OR source_ref = seller_id
  );

COMMIT;
