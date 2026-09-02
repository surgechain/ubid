\pset tuples_only off
\echo '--- before ---'
SELECT (SELECT count(*) FROM reservation_item) AS reservation_rows_all,
       (SELECT count(*) FROM reservation_item WHERE deleted_at IS NULL) AS live,
       (SELECT sum(reserved_quantity) FROM inventory_level) AS reserved_units;

-- A soft-deleted reservation still holds stock: Medusa recomputes
-- inventory_level.reserved_quantity from every reservation row it can see,
-- deleted_at or not. Releasing therefore means REMOVING the row, not marking it.
-- Only rows whose order is already gone are removed here.
DELETE FROM reservation_item ri
 WHERE ri.deleted_at IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM order_item oi
      JOIN "order" o ON o.id = oi.order_id AND o.deleted_at IS NULL
     WHERE oi.item_id = ri.line_item_id);

UPDATE inventory_level il
   SET reserved_quantity = COALESCE((
        SELECT sum(ri.quantity) FROM reservation_item ri
         WHERE ri.inventory_item_id = il.inventory_item_id), 0);

\echo '--- after ---'
SELECT (SELECT count(*) FROM reservation_item) AS reservation_rows_all,
       (SELECT count(*) FROM reservation_item WHERE deleted_at IS NULL) AS live,
       (SELECT sum(reserved_quantity) FROM inventory_level) AS reserved_units,
       (SELECT count(*) FROM inventory_level WHERE reserved_quantity > stocked_quantity) AS oversold_levels;
