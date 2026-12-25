-- uBid Phase 5: measurement.
--
-- The roadmap's own §6.3 says "nothing is measured". This migration adds the
-- three things the reads in `apps/api/src/lib/ubid-analytics` need and that no
-- existing table can supply.
--
-- The rule the whole surface is built around, and the reason it exists:
--
--   🔑 "WE CANNOT SEE THIS" AND "THIS IS ZERO" ARE DIFFERENT FACTS.
--
-- Three features shipped today reading a broken query whose catch returned 0,
-- so a permanently-dead number looked like a product nobody bought. The same
-- confusion at the dashboard level is worse, because a funnel of zeroes reads
-- as "the feature does not work" when the truth is "the feature is not
-- instrumented". Nothing here stores a count: counts are READ from the events
-- table, real carts and real orders. What IS stored is the three things that
-- cannot be recovered after the fact:
--
--   1. WHAT A FLAG WAS SET TO AT A PAST MOMENT. `ubid_engagement_flag` holds
--      only the present value and an `updated_at`. A funnel "by feature flag"
--      over last week is otherwise unanswerable — and answering it from the
--      current value is a guess dressed as a measurement.
--   2. A PER-EXPERIMENT SECRET. Variant assignment is an HMAC, so a client
--      cannot compute which arm it is in and cannot ask for one.
--   3. THE ASSIGNMENT ITSELF, append-only, so a customer stays in one arm for
--      the life of the experiment even if the weights are later edited, and so
--      a funnel can be split by arm at all.

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────
-- 1. Feature-flag state over time.
--
-- Append-only. A BASELINE row is written for every flag that exists right now,
-- which means history starts AT THIS MIGRATION: any window beginning before the
-- baseline is reported UNMEASURABLE for flag state rather than back-filled with
-- today's value. Pretending the present value held last week is precisely the
-- "unknown became a number" fault this phase exists to stop.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_analytics_flag_state (
  id           bigserial PRIMARY KEY,
  key          text NOT NULL,
  enabled      boolean NOT NULL,
  config       jsonb NOT NULL DEFAULT '{}'::jsonb,
  observed_at  timestamptz NOT NULL DEFAULT now(),
  -- BASELINE: the state as it stood when history began. TRIGGER: a real change.
  source       text NOT NULL DEFAULT 'TRIGGER',

  CONSTRAINT ubid_afs_source_ck CHECK (source IN ('TRIGGER','BASELINE')),
  CONSTRAINT ubid_afs_key_ck CHECK (length(btrim(key)) > 0)
);

CREATE INDEX IF NOT EXISTS ubid_afs_key_time_idx
  ON ubid_analytics_flag_state (key, observed_at DESC);

-- History is evidence. Editing it would let a bad week be rewritten into a good
-- one, which is the only reason anyone would ever want to.
CREATE OR REPLACE FUNCTION ubid_analytics_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ubid analytics history is append-only: % on %.', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_analytics_flag_state_frozen ON ubid_analytics_flag_state;
CREATE TRIGGER ubid_analytics_flag_state_frozen
  BEFORE UPDATE OR DELETE ON ubid_analytics_flag_state
  FOR EACH ROW EXECUTE FUNCTION ubid_analytics_append_only();

-- Record a change the moment it happens. Writing this from application code
-- would miss every flag flipped with psql, and an admin flipping a kill switch
-- by hand at 3am is exactly the change a funnel most needs to know about.
CREATE OR REPLACE FUNCTION ubid_analytics_record_flag_state() RETURNS trigger AS $$
BEGIN
  -- A no-op UPDATE (Medusa writes `updated_at` on save) is not a state change,
  -- and recording it would make a stable flag look like it changed mid-window.
  IF TG_OP = 'UPDATE'
     AND NEW.enabled IS NOT DISTINCT FROM OLD.enabled
     AND NEW.config  IS NOT DISTINCT FROM OLD.config THEN
    RETURN NULL;
  END IF;
  INSERT INTO ubid_analytics_flag_state (key, enabled, config, source)
  VALUES (NEW.key, NEW.enabled, NEW.config, 'TRIGGER');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_analytics_flag_state_record ON ubid_engagement_flag;
CREATE TRIGGER ubid_analytics_flag_state_record
  AFTER INSERT OR UPDATE ON ubid_engagement_flag
  FOR EACH ROW EXECUTE FUNCTION ubid_analytics_record_flag_state();

-- The baseline. One row per flag, only if that flag has no history at all, so
-- re-running this migration cannot invent a second "history start".
INSERT INTO ubid_analytics_flag_state (key, enabled, config, source)
SELECT f.key, f.enabled, f.config, 'BASELINE'
  FROM ubid_engagement_flag f
 WHERE NOT EXISTS (
   SELECT 1 FROM ubid_analytics_flag_state s WHERE s.key = f.key
 );

-- ─────────────────────────────────────────────────────────────────────────
-- 2. The per-experiment secret.
--
-- 🔑 THIS IS WHAT MAKES AN ARM UNGUESSABLE. Assignment is
-- HMAC(pepper, salt || experiment || customer) — the salt lives here, the
-- pepper lives in the server environment, and neither is returned by any route.
-- Without both, a client cannot compute its own bucket, and because no request
-- anywhere names a variant, it cannot choose one either. A bare hash of the
-- customer id would be reproducible by anyone who knows their own id, which is
-- everyone.
--
-- Immutable: rotating a salt would silently re-roll every customer not yet
-- recorded in the table below, making two halves of one experiment's funnel
-- incomparable while both still looked like measurements.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_analytics_experiment_secret (
  experiment_key  text PRIMARY KEY,
  -- Hex, 32 bytes. Generated by the server on first assignment.
  salt            text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_aes_salt_ck CHECK (length(salt) >= 32),
  CONSTRAINT ubid_aes_key_ck CHECK (experiment_key = lower(btrim(experiment_key))
                                    AND length(experiment_key) > 0)
);

DROP TRIGGER IF EXISTS ubid_analytics_secret_frozen ON ubid_analytics_experiment_secret;
CREATE TRIGGER ubid_analytics_secret_frozen
  BEFORE UPDATE OR DELETE ON ubid_analytics_experiment_secret
  FOR EACH ROW EXECUTE FUNCTION ubid_analytics_append_only();

-- ─────────────────────────────────────────────────────────────────────────
-- 3. Recorded assignments.
--
-- The HMAC alone is already stable, so this table is not a cache — it is the
-- record that makes a split funnel auditable, and the thing that PINS a
-- customer when the weights are later edited. Without it, moving a 50/50 split
-- to 80/20 would move customers between arms retroactively and every number
-- measured before the edit would quietly become wrong.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_analytics_assignment (
  experiment_key  text NOT NULL,
  customer_id     text NOT NULL,
  variant         text NOT NULL,
  -- The bucket that produced it, kept so an assignment can be re-derived and
  -- checked against the secret rather than taken on trust.
  bucket_ppm      integer NOT NULL,
  assigned_at     timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (experiment_key, customer_id),
  CONSTRAINT ubid_aa_bucket_ck CHECK (bucket_ppm >= 0 AND bucket_ppm < 1000000),
  CONSTRAINT ubid_aa_variant_ck CHECK (length(btrim(variant)) > 0)
);

CREATE INDEX IF NOT EXISTS ubid_aa_variant_idx
  ON ubid_analytics_assignment (experiment_key, variant);

-- 🔑 Append-only, so "the same customer always gets the same variant" is a
-- property of the database and not of a code path that a later feature can
-- forget. An experiment that must be re-rolled gets a new experiment key.
DROP TRIGGER IF EXISTS ubid_analytics_assignment_frozen ON ubid_analytics_assignment;
CREATE TRIGGER ubid_analytics_assignment_frozen
  BEFORE UPDATE OR DELETE ON ubid_analytics_assignment
  FOR EACH ROW EXECUTE FUNCTION ubid_analytics_append_only();

COMMIT;
