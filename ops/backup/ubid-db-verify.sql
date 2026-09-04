-- uBid database state fingerprint.
--
-- Run against the LIVE database and against a RESTORED copy; the two outputs
-- must be identical. That is what makes a restore *proven* rather than merely
-- "it did not error".
--
--   psql -d <db> -tAF'|' -f ops/backup/ubid-db-verify.sql
--
-- Read-only: every statement is a SELECT.

select '01 tables',            count(*)::text from information_schema.tables where table_schema='public';
select '02 sellers',           count(*)::text from seller;
select '03 seller_handles',    string_agg(handle, ',' order by handle) from seller;
select '04 products',          count(*)::text from product;
select '05 product_variants',  count(*)::text from product_variant;
select '06 categories',        count(*)::text from product_category;
select '07 departments',       string_agg(name, ',' order by name) from product_category where parent_category_id is null or parent_category_id = '';
select '08 category_links',    count(*)::text from product_category_product;
select '09 prices',            count(*)::text from price;
select '10 price_sets',        count(*)::text from price_set;
select '11 price_lists',       count(*)::text from price_list;
select '12 price_rules',       count(*)::text from price_rule;
select '13 regions',           count(*)::text from region;
select '14 currencies',        string_agg(distinct currency_code, ',') from price;
select '15 customers',         count(*)::text from customer;
select '16 orders',            count(*)::text from "order";
select '17 users',             count(*)::text from "user";
select '18 api_keys',          count(*)::text from api_key;
select '19 stores',            count(*)::text from store;
select '20 import_sources',    count(*)::text from ubid_import_source;
select '21 import_jobs',       count(*)::text from ubid_import_job;
select '22 import_items',      count(*)::text from ubid_import_item;
select '23 import_events',     count(*)::text from ubid_import_event;
select '24 price_proposals',   count(*)::text from ubid_price_proposal;
select '25 proposal_events',   count(*)::text from ubid_price_proposal_event;
select '26 proposal_policies', count(*)::text from ubid_price_proposal_policy;
select '27 bargain_mandates',  count(*)::text from ubid_bargaining_mandate;
-- Content, not just cardinality: the actual money on the actual offers.
select '28 price_checksum',    md5(string_agg(id || ':' || amount || ':' || currency_code, ',' order by id)) from price;
select '29 product_checksum',  md5(string_agg(id || ':' || coalesce(handle,'') || ':' || coalesce(status::text,''), ',' order by id)) from product;
select '30 seller_checksum',   md5(string_agg(id || ':' || coalesce(handle,'') || ':' || coalesce(name,''), ',' order by id)) from seller;
select '31 category_checksum', md5(string_agg(id || ':' || coalesce(handle,'') || ':' || coalesce(parent_category_id,'-'), ',' order by id)) from product_category;
select '32 order_checksum',    md5(string_agg(id || ':' || coalesce(status::text,''), ',' order by id)) from "order";
