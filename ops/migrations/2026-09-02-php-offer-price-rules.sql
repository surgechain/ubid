\pset tuples_only off
\echo '=== BEFORE: rule shape by currency ==='
SELECT p.currency_code, r.attribute, count(*) FROM price p
LEFT JOIN price_rule r ON r.price_id=p.id AND r.deleted_at IS NULL
WHERE p.deleted_at IS NULL GROUP BY 1,2 ORDER BY 1,2;

BEGIN;
-- Each PHP price was cloned from a USD price ('price_php_' || substr(usd_id,7)).
-- Native offer prices are disambiguated by an offer_id rule; my clones carried a
-- region_id rule instead, so within a variant's shared price set the resolver
-- could not tell one seller's price from another's and returned the cheapest.
-- Give every PHP price the same offer_id rule as its source, then drop the
-- region rule that was standing in for it.
INSERT INTO price_rule (id, value, priority, price_id, created_at, updated_at, attribute, operator)
SELECT 'prule_oid_' || substr(php.id, 11), src_rule.value, 0, php.id, now(), now(), 'offer_id', 'eq'
FROM price php
JOIN price src        ON src.id = 'price_' || substr(php.id, 11)
JOIN price_rule src_rule ON src_rule.price_id = src.id
                        AND src_rule.attribute = 'offer_id'
                        AND src_rule.deleted_at IS NULL
WHERE php.currency_code = 'php'
  AND php.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM price_rule x
                   WHERE x.price_id = php.id AND x.attribute = 'offer_id' AND x.deleted_at IS NULL);

DELETE FROM price_rule r
USING price p
WHERE r.price_id = p.id
  AND p.currency_code = 'php'
  AND r.attribute = 'region_id'
  AND EXISTS (SELECT 1 FROM price_rule o
               WHERE o.price_id = p.id AND o.attribute = 'offer_id' AND o.deleted_at IS NULL);

-- rules_count must match the number of live rules or the price never matches.
UPDATE price p SET rules_count = c.n
FROM (SELECT price_id, count(*) AS n FROM price_rule WHERE deleted_at IS NULL GROUP BY price_id) c
WHERE p.id = c.price_id AND p.currency_code = 'php' AND p.rules_count IS DISTINCT FROM c.n;
COMMIT;

\echo ''
\echo '=== AFTER: rule shape by currency ==='
SELECT p.currency_code, r.attribute, count(*) FROM price p
LEFT JOIN price_rule r ON r.price_id=p.id AND r.deleted_at IS NULL
WHERE p.deleted_at IS NULL GROUP BY 1,2 ORDER BY 1,2;
