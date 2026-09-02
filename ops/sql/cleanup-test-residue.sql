\pset tuples_only off
\echo '--- before ---'
SELECT (SELECT count(*) FROM customer WHERE deleted_at IS NULL AND (email LIKE '%@ubid.test' OR email LIKE '%@mercur.test')) AS test_customers,
       (SELECT count(*) FROM "order" WHERE deleted_at IS NULL) AS live_orders,
       (SELECT count(*) FROM reservation_item WHERE deleted_at IS NULL) AS live_reservations,
       (SELECT sum(reserved_quantity) FROM inventory_level) AS reserved_units,
       (SELECT count(*) FROM ubid_import_job) AS import_jobs;

-- Release the inventory these acceptance orders were holding BEFORE the orders
-- go away. A soft-deleted reservation still holds stock: Medusa recomputes
-- inventory_level.reserved_quantity from every reservation row it can see,
-- deleted_at or not, so releasing means DELETING the row. Marking it deleted
-- is how 38 units ended up held by nothing.
DELETE FROM reservation_item ri
 WHERE ri.line_item_id IN (
     SELECT oi.item_id FROM order_item oi
      JOIN "order" o ON o.id = oi.order_id
      JOIN customer c ON c.id = o.customer_id
     WHERE c.email LIKE '%@ubid.test' OR c.email LIKE '%@mercur.test');

UPDATE "order" o SET deleted_at = now()
 FROM customer c WHERE c.id = o.customer_id AND o.deleted_at IS NULL
   AND (c.email LIKE '%@ubid.test' OR c.email LIKE '%@mercur.test');

UPDATE cart ct SET deleted_at = now()
 WHERE ct.deleted_at IS NULL AND (ct.email LIKE '%@ubid.test' OR ct.email LIKE '%@mercur.test');

UPDATE customer SET deleted_at = now()
 WHERE deleted_at IS NULL AND (email LIKE '%@ubid.test' OR email LIKE '%@mercur.test');

\echo '--- after ---'
SELECT (SELECT count(*) FROM customer WHERE deleted_at IS NULL AND (email LIKE '%@ubid.test' OR email LIKE '%@mercur.test')) AS test_customers,
       (SELECT count(*) FROM "order" WHERE deleted_at IS NULL) AS live_orders,
       (SELECT count(*) FROM reservation_item WHERE deleted_at IS NULL) AS live_reservations,
       (SELECT count(*) FROM seller WHERE deleted_at IS NULL) AS live_sellers,
       (SELECT count(*) FROM product WHERE deleted_at IS NULL AND status='published') AS published_products;
