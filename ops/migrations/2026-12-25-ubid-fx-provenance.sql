-- F-38 · Provenance for peso prices.  🛑 LAUNCH GATE, ADR-004 ruling 8.
--
-- The ruling (owner, 2026-12-25): a PHP price must come from a real seller-set
-- price, or from a recorded FX source carrying a rate and the date it was
-- observed. Never a hardcoded multiplier. Live evidence, re-probed before this
-- file was written: 1,214 live PHP prices, of which 1,112 sit in the same
-- price_set as a USD price at exactly 56.0000x it — ONE distinct ratio across
-- all 1,112 rows, zero variance. ops/migrations/2026-09-02-php-offer-price-rules.sql
-- states the cloning outright.
--
-- ⛔ This file is ADDITIVE ONLY and re-pricing is NOT part of it.
--    * No UPDATE, no DELETE, no re-pricing pass. C-12's recorder is an
--      append-only trigger on `price`, so a bulk pass would permanently write
--      thousands of fabricated history rows — manufacturing the very fake "was"
--      C-12 exists to prevent.
--    * `price`, `price_rule`, `ubid_price_history` and
--      `ubid_record_price_change()` are not touched. The three
--      ubid_price_recorder_* triggers are left exactly as they are.
--    * The 1,112 cloned rows STAY. They are the evidence. What changes is that
--      they are now *nameable*: a price with no row in ubid_price_provenance is
--      UNKNOWN, and the launch assertion fails while any buyer-visible peso
--      price is UNKNOWN.
--
-- UNKNOWN is deliberately NOT a storable basis. It is the absence of a record.
-- A system that can assert "provenance: unknown" as a fact lets a backfill
-- write 1,112 rows of nothing and call the gate satisfied.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. The FX source record. One row per (source, currency pair, observed date).
-- ---------------------------------------------------------------------------
-- A rate without a source and a date is a multiplier with better manners, so
-- every column that makes it an observation is NOT NULL. `observed_date` is
-- the date the rate was quoted by the source, not the date someone typed it
-- in: `recorded_at` is that, and the two are separate on purpose.

CREATE TABLE IF NOT EXISTS ubid_fx_rate (
  id              text PRIMARY KEY,
  base_currency   text NOT NULL,
  quote_currency  text NOT NULL,
  rate            numeric NOT NULL,
  source          text NOT NULL,
  observed_date   date NOT NULL,
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  recorded_by     text NOT NULL,
  note            text,

  CONSTRAINT ubid_fxr_rate_positive_ck CHECK (rate > 0),

  CONSTRAINT ubid_fxr_currency_ck CHECK (
    base_currency ~ '^[a-z]{3}$'
    AND quote_currency ~ '^[a-z]{3}$'
    AND base_currency <> quote_currency
  ),

  -- "nobody" is a string; an empty string is not a source at all.
  CONSTRAINT ubid_fxr_attributed_ck CHECK (
    length(btrim(source)) > 0 AND length(btrim(recorded_by)) > 0
  ),

  -- A rate observed before the marketplace existed is a typo, not a quote.
  -- now() cannot appear in a CHECK (it is not IMMUTABLE), so the upper bound
  -- on observed_date is enforced in apps/api/src/lib/ubid-fx, not here.
  CONSTRAINT ubid_fxr_observed_plausible_ck CHECK (observed_date >= DATE '2020-01-01'),

  CONSTRAINT ubid_fxr_one_observation_ck
    UNIQUE (base_currency, quote_currency, source, observed_date),

  -- Exists only so ubid_price_provenance can point a COMPOSITE foreign key at
  -- it; see ubid_pp_fx_matches_source_fk below. Trivially unique (id is the PK).
  CONSTRAINT ubid_fxr_snapshot_key_ck
    UNIQUE (id, base_currency, rate, source, observed_date)
);

CREATE INDEX IF NOT EXISTS ubid_fxr_pair_date_idx
  ON ubid_fx_rate (base_currency, quote_currency, observed_date DESC);

-- ---------------------------------------------------------------------------
-- 2. The provenance record. One row per price row, at most.
-- ---------------------------------------------------------------------------
-- There is deliberately NO foreign key to price(id):
--   * ON DELETE CASCADE would destroy the provenance record of a price someone
--     deleted — exactly the evidence an audit needs.
--   * ON DELETE RESTRICT would let this table block a seller's own price edit,
--     and the ruling is explicit that the gate must not take the storefront
--     down today.
-- An orphaned provenance row is harmless; the detector reports it.

CREATE TABLE IF NOT EXISTS ubid_price_provenance (
  price_id        text PRIMARY KEY,
  currency_code   text NOT NULL,
  basis           text NOT NULL,

  -- SELLER_SET: who set it, and against what. A price attributed to nobody is
  -- indistinguishable from a cloned one.
  set_by          text,
  reference       text,

  -- FX_CONVERTED: a SNAPSHOT of the rate as applied, not merely a pointer to
  -- it. A pointer alone would let a later correction of ubid_fx_rate silently
  -- restate what a buyer was charged.
  fx_rate_id      text,
  base_currency   text,
  rate            numeric,
  rate_source     text,
  observed_date   date,

  recorded_at     timestamptz NOT NULL DEFAULT now(),
  recorded_by     text NOT NULL,
  note            text,

  -- Two admissible bases. UNKNOWN is absence, and 'MULTIPLIER' is not a basis
  -- a price may claim: that is the thing being refused.
  CONSTRAINT ubid_pp_basis_ck CHECK (basis IN ('SELLER_SET', 'FX_CONVERTED')),

  CONSTRAINT ubid_pp_currency_ck CHECK (currency_code ~ '^[a-z]{3}$'),

  CONSTRAINT ubid_pp_seller_set_shape_ck CHECK (
    basis <> 'SELLER_SET' OR (
      length(btrim(coalesce(set_by, ''))) > 0
      AND length(btrim(coalesce(reference, ''))) > 0
      AND fx_rate_id IS NULL AND base_currency IS NULL AND rate IS NULL
      AND rate_source IS NULL AND observed_date IS NULL
    )
  ),

  -- This is the refusal the card asks for: an FX_CONVERTED price with no rate,
  -- no source or no observed date cannot be stored at all.
  CONSTRAINT ubid_pp_fx_shape_ck CHECK (
    basis <> 'FX_CONVERTED' OR (
      fx_rate_id IS NOT NULL
      AND rate IS NOT NULL AND rate > 0
      AND length(btrim(coalesce(rate_source, ''))) > 0
      AND observed_date IS NOT NULL
      AND base_currency ~ '^[a-z]{3}$'
      AND base_currency <> currency_code
      AND set_by IS NULL AND reference IS NULL
    )
  ),

  CONSTRAINT ubid_pp_attributed_ck CHECK (length(btrim(recorded_by)) > 0),

  -- The snapshot must BE the referenced observation, column for column. MATCH
  -- SIMPLE: with every FX column NULL (a SELLER_SET row) the constraint is not
  -- checked, and ubid_pp_fx_shape_ck forces all five non-null on an
  -- FX_CONVERTED row, so the match is mandatory exactly where it matters.
  CONSTRAINT ubid_pp_fx_matches_source_fk
    FOREIGN KEY (fx_rate_id, base_currency, rate, rate_source, observed_date)
    REFERENCES ubid_fx_rate (id, base_currency, rate, source, observed_date)
    ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS ubid_pp_basis_idx ON ubid_price_provenance (basis);
CREATE INDEX IF NOT EXISTS ubid_pp_currency_idx ON ubid_price_provenance (currency_code);
CREATE INDEX IF NOT EXISTS ubid_pp_rate_idx ON ubid_price_provenance (fx_rate_id);

-- ---------------------------------------------------------------------------
-- 3. The one definition of "buyer-visible peso price".
-- ---------------------------------------------------------------------------
-- The detector and the launch assertion both read THIS view. Two definitions
-- of buyer-visible is how a gate passes on rows a buyer can still see.
--
-- A peso price is buyer-visible when a shopper in the PH region can be charged
-- it: the price is live, it resolves through a live offer_id rule to a live
-- offer on a live variant of a PUBLISHED product, and — if it belongs to a
-- price_list — that list is active and inside its window. Mercur keeps an
-- offer's ladder on the master variant's price set scoped by an `offer_id`
-- rule, so a peso price with no live offer_id rule reaches no cart.

CREATE OR REPLACE VIEW ubid_php_price_provenance AS
SELECT
  p.id                                   AS price_id,
  p.price_set_id,
  p.currency_code,
  p.amount,
  p.price_list_id,
  r.value                                AS offer_id,
  o.seller_id,
  v.id                                   AS variant_id,
  prod.id                                AS product_id,
  COALESCE(pp.basis, 'UNKNOWN')          AS basis,
  pp.set_by,
  pp.reference,
  pp.base_currency,
  pp.rate,
  pp.rate_source,
  pp.observed_date,
  (
    o.id IS NOT NULL
    AND v.id IS NOT NULL
    AND prod.id IS NOT NULL
    AND prod.status = 'published'
    AND (
      p.price_list_id IS NULL
      OR (
        pl.id IS NOT NULL
        AND pl.status = 'active'
        AND (pl.starts_at IS NULL OR pl.starts_at <= now())
        AND (pl.ends_at   IS NULL OR pl.ends_at   >  now())
      )
    )
  )                                      AS buyer_visible
FROM price p
LEFT JOIN ubid_price_provenance pp ON pp.price_id = p.id
LEFT JOIN price_rule r
       ON r.price_id = p.id AND r.attribute = 'offer_id' AND r.deleted_at IS NULL
LEFT JOIN offer o            ON o.id = r.value         AND o.deleted_at IS NULL
LEFT JOIN product_variant v  ON v.id = o.variant_id    AND v.deleted_at IS NULL
LEFT JOIN product prod       ON prod.id = v.product_id AND prod.deleted_at IS NULL
LEFT JOIN price_list pl      ON pl.id = p.price_list_id AND pl.deleted_at IS NULL
WHERE p.currency_code = 'php'
  AND p.deleted_at IS NULL
  -- SIMULATED demo rows are excluded: their peso amounts are authored, carry no
  -- foreign source, and are never offered to a real buyer as a real price.
  -- Created by apps/api/src/scripts/seed-demo-storefront.ts; removed by
  -- ops/demo/purge.sh. Including them would report a provenance gap that is not
  -- one, which is the opposite of what this gate is for.
  AND COALESCE(prod.metadata->>'is_demo', '') <> 'true';

COMMIT;
