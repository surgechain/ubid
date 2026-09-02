\pset tuples_only off
\echo '--- before ---'
SELECT sum(reserved_quantity) AS reserved_total,
       (SELECT count(*) FROM reservation_item WHERE deleted_at IS NULL) AS live_reservations
FROM inventory_level;

-- Reconcile reserved_quantity against live reservations, exactly as Medusa's own
-- reconcile-inventory-reserved-quantity migration does. Safer than a delta:
-- it converges no matter how many partial cleanups ran before.
UPDATE inventory_level il
SET reserved_quantity = COALESCE(r.qty, 0)
FROM (
  SELECT il2.id,
         (SELECT COALESCE(sum(ri.quantity), 0)
            FROM reservation_item ri
           WHERE ri.inventory_item_id = il2.inventory_item_id) AS qty
         -- deliberately NOT filtered by deleted_at: Medusa counts every row it
         -- can still see, so filtering here reports a release that never happened
  FROM inventory_level il2
) r
WHERE il.id = r.id AND il.reserved_quantity IS DISTINCT FROM COALESCE(r.qty, 0);

\echo '--- after ---'
SELECT sum(reserved_quantity) AS reserved_total,
       sum(stocked_quantity)  AS stocked_total,
       (SELECT count(*) FROM reservation_item WHERE deleted_at IS NULL) AS live_reservations,
       (SELECT count(*) FROM "order" WHERE deleted_at IS NULL) AS live_orders,
       (SELECT count(*) FROM seller WHERE deleted_at IS NULL) AS sellers,
       (SELECT count(*) FROM offer WHERE deleted_at IS NULL) AS offers
FROM inventory_level;
