#!/usr/bin/env bash
# Remove every demo row created by seed-demo-storefront.ts.
#   bash ops/demo/purge.sh            # show what would go
#   bash ops/demo/purge.sh --confirm  # delete it
set -euo pipefail
cd "$(dirname "$0")/../.."
DBURL=$(grep -m1 '^DATABASE_URL' apps/api/.env | cut -d= -f2-)
MARK="UBID-DEMO-STOREFRONT-SIMULATED"

read -r -d '' SCOPE <<SQL || true
  demo_seller  AS (SELECT id FROM seller WHERE metadata->>'ubid_demo' = '$MARK'),
  demo_product AS (SELECT id FROM product WHERE metadata->>'ubid_demo' = '$MARK'),
  demo_variant AS (SELECT v.id FROM product_variant v JOIN demo_product p ON v.product_id = p.id),
  demo_offer   AS (SELECT o.id FROM offer o WHERE o.metadata->>'ubid_demo' = '$MARK'
                      OR o.variant_id IN (SELECT id FROM demo_variant))
SQL

if [ "${1:-}" != "--confirm" ]; then
  psql "$DBURL" -q -t -A -F' | ' <<SQL
WITH $SCOPE
SELECT 'sellers',  count(*) FROM demo_seller
UNION ALL SELECT 'products', count(*) FROM demo_product
UNION ALL SELECT 'variants', count(*) FROM demo_variant
UNION ALL SELECT 'offers',   count(*) FROM demo_offer;
SQL
  echo "dry run — re-run with --confirm to delete"
  exit 0
fi

psql "$DBURL" -v ON_ERROR_STOP=1 -q <<SQL
BEGIN;
WITH $SCOPE
, px AS (DELETE FROM price WHERE price_set_id IN (
      SELECT price_set_id FROM product_variant_price_set
       WHERE variant_id IN (SELECT id FROM demo_variant)) RETURNING 1)
SELECT count(*) FROM px;

WITH $SCOPE
, oo AS (DELETE FROM offer WHERE id IN (SELECT id FROM demo_offer) RETURNING 1)
SELECT count(*) FROM oo;

WITH $SCOPE
, vv AS (DELETE FROM product_variant WHERE id IN (SELECT id FROM demo_variant) RETURNING 1)
SELECT count(*) FROM vv;

WITH $SCOPE
, pp AS (DELETE FROM product WHERE id IN (SELECT id FROM demo_product) RETURNING 1)
SELECT count(*) FROM pp;

WITH $SCOPE
, ss AS (DELETE FROM seller WHERE id IN (SELECT id FROM demo_seller) RETURNING 1)
SELECT count(*) FROM ss;
-- Inventory items and their levels. The offer creates these, and they survive
-- a product delete, so a re-seed otherwise collides on sku.
DELETE FROM inventory_level WHERE inventory_item_id IN
  (SELECT id FROM inventory_item WHERE sku LIKE 'DEMO-%');
DELETE FROM inventory_item WHERE sku LIKE 'DEMO-%';

-- The member and its auth identity, which the seller delete leaves behind.
-- Without this a re-seed cannot register the same email and fails with an
-- undefined auth identity.
DELETE FROM member WHERE email LIKE '%demo-store.ubid.test';
DELETE FROM auth_identity ai
 WHERE EXISTS (SELECT 1 FROM provider_identity pi
                WHERE pi.auth_identity_id = ai.id
                  AND pi.entity_id LIKE '%demo-store.ubid.test');
DELETE FROM provider_identity WHERE entity_id LIKE '%demo-store.ubid.test';
COMMIT;
SQL
rm -rf apps/storefront/public/demo \
       apps/storefront/.next/standalone/apps/storefront/public/demo
echo "demo rows and images removed"
