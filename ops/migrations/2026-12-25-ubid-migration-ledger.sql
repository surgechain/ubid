-- The applied-migration ledger.
--
-- Why this exists. uBid's migrations are hand-run SQL in this directory. They
-- are not part of Medusa's migration run, nothing in the application
-- reconciles them, and until now nothing recorded which of them had been
-- applied. Two incidents on 2026-12-25 came from that gap:
--
--   * 2026-12-25-ubid-variant-shipping-seller-scope.sql was never applied, so
--     ubid_variant_shipping had no seller_id column while five committed
--     commits queried it. Every seller-scoped shipping read would have thrown
--     `column seller_id does not exist`;
--   * 2026-12-25-ubid-wanted.sql was never applied, so both Wanted routes
--     would have 500'd on a missing table.
--
-- Neither was caught by a test, because every unit spec builds its own scratch
-- database and applies the migrations itself. Those specs prove the code works
-- against the schema it EXPECTS; nothing compared that against the schema that
-- EXISTS.
--
-- ops/schema-guard/check.ts now makes that comparison, and it derives what to
-- expect by parsing the DDL in these files. But the schema alone cannot answer
-- one question that matters more than any other before someone runs SQL
-- against production: is this object missing because a migration was FORGOTTEN,
-- or because it was deliberately WITHHELD? Both look identical — absent. This
-- table is where that difference is recorded, so the answer is a stored fact
-- rather than an inference.
--
-- What this file does NOT do. It applies no other migration and alters no
-- existing table. The guard that reads this ledger applies nothing either: it
-- names the file and stops. A tool that auto-applies hand-written SQL is how a
-- half-written migration reaches production.

BEGIN;

CREATE TABLE IF NOT EXISTS ubid_migration (
  -- The basename as it appears in ops/migrations/. Not a generated id: the
  -- filename is the only identity these migrations have.
  filename     text PRIMARY KEY,

  -- APPLIED means it ran. WITHHELD means a human decided it must not run yet,
  -- and the reason is in `note` — enforced below, because a withheld migration
  -- with no recorded reason is indistinguishable from a forgotten one, which
  -- is the entire failure this table exists to end.
  state        text NOT NULL,

  -- sha256 of the file at the moment it was recorded. Nullable: a file cannot
  -- hash itself as it runs, and the backfill below cannot know what the text
  -- was when a migration ran months ago. A NULL checksum means "not recorded",
  -- never "matches" — the guard compares only rows that carry one.
  checksum     text,

  -- When it ran. NULL for a backfilled row, because that time was never
  -- recorded and a guess would read exactly like a measurement.
  applied_at   timestamptz,

  --   APPLY               the migration recorded itself as it ran
  --   MARKED_BY_OPERATOR  a person recorded it, having checked the objects
  --   BACKFILL_INFERRED   inferred from the presence of its objects, below
  --   WITHHELD_DECLARED   a person recorded a decision not to run it
  evidence     text NOT NULL,
  recorded_by  text NOT NULL,
  note         text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_mig_state_ck CHECK (state IN ('APPLIED','WITHHELD')),

  CONSTRAINT ubid_mig_evidence_ck CHECK (evidence IN (
    'APPLY','MARKED_BY_OPERATOR','BACKFILL_INFERRED','WITHHELD_DECLARED'
  )),

  CONSTRAINT ubid_mig_evidence_matches_state_ck CHECK (
    (state = 'WITHHELD') = (evidence = 'WITHHELD_DECLARED')
  ),

  -- An observed apply time or none at all. An inferred row must not carry one:
  -- a fabricated timestamp is worse than a NULL, because a reader cannot tell
  -- it was fabricated.
  CONSTRAINT ubid_mig_applied_ts_ck CHECK (
    (state = 'APPLIED' AND evidence <> 'BACKFILL_INFERRED') = (applied_at IS NOT NULL)
  ),

  -- The load-bearing one. WITHHELD without a reason is not a decision on
  -- record; it is an absence with a label.
  CONSTRAINT ubid_mig_withheld_reason_ck CHECK (
    state <> 'WITHHELD' OR (note IS NOT NULL AND length(btrim(note)) > 0)
  ),

  CONSTRAINT ubid_mig_checksum_ck CHECK (
    checksum IS NULL OR checksum ~ '^[0-9a-f]{64}$'
  ),

  CONSTRAINT ubid_mig_filename_ck CHECK (
    filename ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}-[A-Za-z0-9._-]+\.sql$'
  ),

  CONSTRAINT ubid_mig_recorded_by_ck CHECK (length(btrim(recorded_by)) > 0)
);

CREATE INDEX IF NOT EXISTS ubid_mig_state_idx ON ubid_migration (state);

-- This file, recorded by itself as it runs.
INSERT INTO ubid_migration
  (filename, state, checksum, applied_at, evidence, recorded_by, note)
VALUES (
  '2026-12-25-ubid-migration-ledger.sql', 'APPLIED', NULL, now(), 'APPLY',
  'ops/migrations/2026-12-25-ubid-migration-ledger.sql',
  'Recorded by the file itself. No checksum: a file cannot hash itself as it runs; the guard''s `mark` command records one.'
)
ON CONFLICT (filename) DO NOTHING;

-- ─────────────────────────────────────────────────────────────────────────
-- Backfill, by evidence rather than by assertion.
--
-- The eight-plus migrations already applied to dev have no record of having
-- run, and inventing one would be the same class of lie this table exists to
-- prevent. So each is credited only if an object it creates is actually
-- present, the row is marked BACKFILL_INFERRED, and applied_at stays NULL.
--
-- ⚠ The sentinel list below is HAND-WRITTEN, and it is a one-time snapshot of
-- the files that existed on 2026-12-25 — it is not maintained and must not be
-- extended. Every migration written after this one records itself, or is
-- recorded with `mark`. A file missing from this list is not treated as
-- unapplied: the guard reports it as "applied but unrecorded" when its objects
-- are present, which is a prompt to record it, not a failure.
--
-- Re-runnable: ON CONFLICT DO NOTHING, so a second apply never overwrites a
-- real APPLY row or a withheld decision with an inference.
-- ─────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  r record;
  v_present boolean;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('2026-09-02-ubid-category-mapping.sql',             'relation', 'ubid_category_map',                NULL::text),
      ('2026-09-02-ubid-import-schema.sql',                'relation', 'ubid_import_job',                  NULL),
      ('2026-09-03-ubid-shopify-connector.sql',            'relation', 'ubid_source_link',                 NULL),
      ('2026-09-04-ubid-bargaining.sql',                   'relation', 'ubid_bargaining_mandate',          NULL),
      ('2026-09-04-ubid-ledger.sql',                       'relation', 'ubid_ledger_entry',                NULL),
      ('2026-09-04-ubid-payment-event.sql',                'relation', 'ubid_payment_event',               NULL),
      ('2026-09-04-ubid-payout-hold.sql',                  'column',   'ubid_ledger_entry',                'available_at'),
      ('2026-09-04-ubid-price-history.sql',                'relation', 'ubid_price_history',               NULL),
      ('2026-09-04-ubid-price-proposal.sql',               'relation', 'ubid_price_proposal',              NULL),
      ('2026-09-04-ubid-seller-provider-account.sql',      'relation', 'ubid_seller_provider_account',     NULL),
      ('2026-09-04-ubid-shipping.sql',                     'relation', 'ubid_variant_shipping',            NULL),
      ('2026-12-25-ubid-ph-fixture-marker.sql',            'relation', 'ubid_fixture_object',              NULL),
      ('2026-12-25-ubid-ph-vat.sql',                       'relation', 'ubid_tax_policy',                  NULL),
      ('2026-12-25-ubid-product-authorship-backfill.sql',  'relation', 'ubid_product_authorship_backfill', NULL),
      ('2026-12-25-ubid-tax-governance.sql',               'function', 'ubid_tax_region_is_managed',       NULL),
      ('2026-12-25-ubid-variant-shipping-seller-scope.sql','column',   'ubid_variant_shipping',            'seller_id'),
      ('2026-12-25-ubid-wanted.sql',                       'relation', 'ubid_wanted_post',                 NULL)
    ) AS t(filename, kind, obj_a, obj_b)
  LOOP
    v_present := CASE r.kind
      WHEN 'relation' THEN to_regclass('public.' || r.obj_a) IS NOT NULL
      WHEN 'column' THEN EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = r.obj_a AND column_name = r.obj_b
      )
      WHEN 'function' THEN EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = r.obj_a
      )
      ELSE false
    END;

    IF v_present THEN
      INSERT INTO ubid_migration
        (filename, state, checksum, applied_at, evidence, recorded_by, note)
      VALUES (
        r.filename, 'APPLIED', NULL, NULL, 'BACKFILL_INFERRED',
        'ops/migrations/2026-12-25-ubid-migration-ledger.sql',
        format(
          'Inferred at ledger creation from the presence of %s%s. When it ran is not recorded, because it never was.',
          r.obj_a, coalesce('.' || r.obj_b, '')
        )
      )
      ON CONFLICT (filename) DO NOTHING;
    END IF;
  END LOOP;
END $$;

-- ─────────────────────────────────────────────────────────────────────────
-- The one withholding on record as of 2026-12-25.
--
-- 2026-12-25-ubid-ph-vat.sql is deliberately NOT applied. It creates
-- ubid_tax_policy with every Philippine scope UNRULED and creates the `ph` tax
-- region; the rate, pricing mode, statutory taxpayer, registration status and
-- TIN are all owner decisions that have not been made. Its absence is a
-- decision, not an oversight, and the guard reports it as WITHHELD rather than
-- telling a supervisor to go and apply it.
--
-- Recorded only if the objects are genuinely absent. If a later operator does
-- apply it, the backfill above records APPLIED and this block writes nothing —
-- the file never contradicts the database it is run against.
-- ─────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF to_regclass('public.ubid_tax_policy') IS NULL THEN
    INSERT INTO ubid_migration
      (filename, state, checksum, applied_at, evidence, recorded_by, note)
    VALUES (
      '2026-12-25-ubid-ph-vat.sql', 'WITHHELD', NULL, NULL, 'WITHHELD_DECLARED',
      'ops/migrations/2026-12-25-ubid-migration-ledger.sql',
      'Withheld as of 2026-12-25. It seeds every PH tax scope UNRULED and creates the `ph` tax region; the rate, pricing mode, statutory taxpayer, registration status and TIN are unmade owner rulings. Withheld on purpose until they are made — not forgotten.'
    )
    ON CONFLICT (filename) DO NOTHING;
  END IF;
END $$;

COMMIT;
