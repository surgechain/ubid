set -e
PG() { PGPASSWORD=$(cat ~/.mercur_dbpass) psql -h localhost -U mercur -d mercur -tAc "$1"; }
PG "delete from ubid_import_event; delete from ubid_import_item; delete from ubid_import_job;" >/dev/null
# Remove every catalogue row any import run created, product-first so a product
# is never left alive with its variants deleted underneath it.
PG "update product set deleted_at=now()
     where deleted_at is null
       and (status='proposed'
            or title like 'uBid Test Compete%'
            or title like 'Aurora %'
            or title like 'Northwind %')" >/dev/null
PG "update product_variant v set deleted_at=now()
     from product p where p.id=v.product_id and p.deleted_at is not null and v.deleted_at is null" >/dev/null
PG "update product_variant set deleted_at=now()
     where deleted_at is null and (sku like 'A-NEW-%' or sku like 'TS-SKU-%')" >/dev/null
PG "update offer set deleted_at=now()
     where deleted_at is null and (sku like 'A-SKU-%' or sku like 'A-NEW-%' or sku like 'TS-SKU-%' or sku like 'A-AMB-%')" >/dev/null
PG "update offer o set deleted_at=now()
     from product_variant v where v.id=o.variant_id and v.deleted_at is not null and o.deleted_at is null" >/dev/null
echo "reset: proposed=$(PG "select count(*) from product where status='proposed' and deleted_at is null") import_rows=$(PG 'select count(*) from ubid_import_item') import_offers=$(PG "select count(*) from offer where deleted_at is null and (sku like 'A-%' or sku like 'TS-%')")"
