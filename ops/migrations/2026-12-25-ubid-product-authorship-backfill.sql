-- Repair seeded product authorship so ownership is the STORE, not the person.
--
-- `POST /vendor/products` stamps `product_change.created_by` with the SELLER
-- id. The seed script (apps/api/src/scripts/seed.ts:787) stamped the primary
-- seller's MEMBER id instead, so all 50 seeded products are authored by a
-- `mem_` id that no seller-scoped ownership check can match — which left every
-- seller locked out of every product in the catalogue.
--
-- The tempting repair was to widen the ownership check to count a seller's
-- members as authors. That is wrong: one member may belong to several stores
-- (a live self-service flow), so it would let a member joining a second store
-- carry write access to the first store's products. The data is wrong here,
-- not the rule, so the data is what gets fixed.
--
-- Reversible: every row changed is recorded in ubid_product_authorship_backfill
-- with its previous value.

BEGIN;

CREATE TABLE IF NOT EXISTS ubid_product_authorship_backfill (
  product_change_id text PRIMARY KEY,
  previous_created_by text NOT NULL,
  new_created_by      text NOT NULL,
  backfilled_at       timestamptz NOT NULL DEFAULT now()
);

WITH owner_of AS (
  SELECT pc.id AS change_id,
         pc.created_by AS previous_created_by,
         sm.seller_id AS new_created_by
    FROM product_change pc
    JOIN product_change_action pca ON pca.product_change_id = pc.id
                                  AND pca.action = 'PRODUCT_ADD'
    JOIN seller_member sm ON sm.member_id = pc.created_by
                         AND sm.deleted_at IS NULL
   WHERE pc.created_by LIKE 'mem\_%'
)
INSERT INTO ubid_product_authorship_backfill
       (product_change_id, previous_created_by, new_created_by)
SELECT change_id, previous_created_by, new_created_by FROM owner_of
ON CONFLICT (product_change_id) DO NOTHING;

UPDATE product_change pc
   SET created_by = b.new_created_by
  FROM ubid_product_authorship_backfill b
 WHERE pc.id = b.product_change_id
   AND pc.created_by = b.previous_created_by;

-- A member who belongs to two stores would make the join above ambiguous and
-- the repair arbitrary. There are none today; refuse rather than guess if that
-- ever changes.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM seller_member WHERE deleted_at IS NULL
     GROUP BY member_id HAVING count(DISTINCT seller_id) > 1
  ) THEN
    RAISE EXCEPTION
      'a member belongs to more than one seller; product authorship cannot be repaired by member lookup';
  END IF;
END $$;

COMMIT;
