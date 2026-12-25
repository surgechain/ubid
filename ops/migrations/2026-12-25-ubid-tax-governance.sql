-- uBid tax governance — the coupling between a ruling and a charge.
--
-- 2026-12-25-ubid-ph-vat.sql created the ruling record and left every PH scope
-- UNRULED. What it did not do is make the ruling govern anything: `tax_rate`
-- is upstream's table, upstream never reads `ubid_tax_policy`, and so an admin
-- creating a default rate on the uBid-managed `ph` region starts charging
-- immediately with the policy still reading UNRULED, while SUSPENDED disables
-- nothing. The state column described a decision; it did not gate one.
--
-- This file closes that gap in DDL rather than in application code, for the
-- same reason ops/migrations/2026-09-04-ubid-ledger.sql enforces append-only
-- and idempotency in the schema: an invariant that lives in one code path is
-- an invariant the next code path forgets. Two statements of the same rule,
-- one in each direction:
--
--   * A LIVE tax_rate on a uBid-managed tax region must be named by an ACTIVE
--     policy that agrees with it on the rate. No ruling, no charge.
--   * An ACTIVE policy must name a tax_rate row that EXISTS, is not
--     soft-deleted, carries a non-NULL rate, sits in the region the policy
--     names, and matches the ruled basis points. No charge, no ruling.
--
-- Both are CONSTRAINT TRIGGERs, DEFERRABLE INITIALLY DEFERRED. That is what
-- makes the pair satisfiable at all: activation needs the rate row and the
-- ACTIVE row to appear together, and with immediate triggers whichever was
-- written first would be rejected by the other. Deferred, the two writes go in
-- one transaction in either order and both rules are checked at COMMIT — so
-- every COMMITTED state of the database satisfies both, and there is no
-- "charging first, ACTIVE second" window for a buyer to be charged inside.
--
-- Activation is therefore, and can only be:
--
--   BEGIN;
--     INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
--       VALUES ('txrate_...', <ruled rate>, ..., true, '<managed region>');
--     UPDATE ubid_tax_policy
--        SET state = 'ACTIVE', medusa_tax_rate_id = 'txrate_...'
--      WHERE jurisdiction = 'PH' AND scope = 'STANDARD';
--   COMMIT;
--
-- and deactivation is the same transaction in reverse. Neither half commits
-- alone.
--
-- No policy is decided here. The rate, the pricing mode, the TIN, the
-- registration status, the statutory taxpayer and the exempt treatment remain
-- exactly as unruled as 2026-12-25-ubid-ph-vat.sql left them; this file
-- creates no tax_rate and activates no policy. It only makes the states that
-- migration defined mean what they say.
--
-- Additive only, and applied to no database by this commit.

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────
-- Which tax regions uBid governs.
--
-- Governance is a property of the region, marked by the metadata the PH
-- migration writes, and it is inherited down the province tree because
-- upstream resolves a province rate under its parent country region
-- (@medusajs/tax 2.18.0, tax-module-service.js getTaxRatesForItem). A province
-- rate under a managed country is just as chargeable, and so just as
-- governed, as the country rate.
--
-- Regions nobody marked — the seven European regions the seed script created —
-- are untouched by every rule in this file.
-- ─────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ubid_tax_region_is_managed(p_region_id text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_managed boolean;
BEGIN
  IF p_region_id IS NULL OR to_regclass('public.tax_region') IS NULL THEN
    RETURN false;
  END IF;

  WITH RECURSIVE ancestry AS (
    SELECT id, parent_id, metadata
      FROM tax_region
     WHERE id = p_region_id
    UNION ALL
    SELECT parent.id, parent.parent_id, parent.metadata
      FROM tax_region parent
      JOIN ancestry child ON parent.id = child.parent_id
  )
  SELECT bool_or(coalesce(metadata ->> 'ubid_managed', '') = 'true')
    INTO v_managed
    FROM ancestry;

  RETURN coalesce(v_managed, false);
END;
$$;

-- Whether a region is the one a policy names, or a province beneath it.
CREATE OR REPLACE FUNCTION ubid_tax_region_is_within(
  p_region_id text,
  p_ancestor_id text
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_found boolean;
BEGIN
  IF p_region_id IS NULL OR p_ancestor_id IS NULL
     OR to_regclass('public.tax_region') IS NULL THEN
    RETURN false;
  END IF;

  WITH RECURSIVE ancestry AS (
    SELECT id, parent_id FROM tax_region WHERE id = p_region_id
    UNION ALL
    SELECT parent.id, parent.parent_id
      FROM tax_region parent
      JOIN ancestry child ON parent.id = child.parent_id
  )
  SELECT bool_or(id = p_ancestor_id) INTO v_found FROM ancestry;

  RETURN coalesce(v_found, false);
END;
$$;

-- ─────────────────────────────────────────────────────────────────────────
-- Rule one: a live rate on a managed region needs an ACTIVE ruling behind it.
--
-- "Live" is `deleted_at IS NULL`, because that is the only thing upstream
-- looks at — a soft-deleted rate is filtered out of applicableRates and
-- charges nothing. A soft-deleted rate on a managed region is therefore left
-- alone: it is a staged row, not a charge.
--
-- A NULL `rate` is refused outright on a live managed row. The system provider
-- reads it as `r.rate || 0` (@medusajs/tax/dist/providers/system.js), so a
-- NULL is a zero tax line nobody declared — the silent zero in its purest form.
-- ─────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ubid_tax_rate_needs_active_policy()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_rate_bps      integer;
  v_scope         text;
  v_upstream_bps  numeric;
  v_active_count  integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT count(*) INTO v_active_count
      FROM ubid_tax_policy
     WHERE state = 'ACTIVE' AND medusa_tax_rate_id = OLD.id;

    IF v_active_count > 0 THEN
      RAISE EXCEPTION
        'tax_rate % is named by an ACTIVE ubid_tax_policy and cannot be deleted. An ACTIVE policy pointing at a rate that no longer exists charges nothing while recording that it charges. Move the policy out of ACTIVE in the same transaction.',
        OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;

    RETURN NULL;
  END IF;

  -- An ACTIVE policy's rate may not quietly become unusable underneath it.
  -- This is the admin soft-delete, which no foreign key can see.
  SELECT count(*) INTO v_active_count
    FROM ubid_tax_policy
   WHERE state = 'ACTIVE' AND medusa_tax_rate_id = NEW.id;

  IF v_active_count > 0 AND NEW.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION
      'tax_rate % is named by an ACTIVE ubid_tax_policy and cannot be soft-deleted. @medusajs/tax drops deleted rates from applicableRates, so the policy would read ACTIVE while getTaxLines returned an empty list. Suspend the policy in the same transaction instead.',
      NEW.id
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF NEW.deleted_at IS NOT NULL THEN
    RETURN NULL;
  END IF;

  IF NOT ubid_tax_region_is_managed(NEW.tax_region_id) THEN
    RETURN NULL;
  END IF;

  IF NEW.rate IS NULL THEN
    RAISE EXCEPTION
      'tax_rate % on uBid-managed region % has a NULL rate, which the system tax provider applies as zero. A zero nobody ruled is indistinguishable on an invoice from a ruled zero-rated supply.',
      NEW.id, NEW.tax_region_id
      USING ERRCODE = 'restrict_violation';
  END IF;

  SELECT rate_bps, scope INTO v_rate_bps, v_scope
    FROM ubid_tax_policy
   WHERE state = 'ACTIVE'
     AND medusa_tax_rate_id = NEW.id
     AND ubid_tax_region_is_within(NEW.tax_region_id, medusa_tax_region_id);

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'tax_rate % charges on uBid-managed tax region % with no ACTIVE ubid_tax_policy naming it. A live rate on a governed region is a charge, and a charge requires a ruling: activate the policy against this rate id in the same transaction, or stage the rate with deleted_at set.',
      NEW.id, NEW.tax_region_id
      USING ERRCODE = 'restrict_violation';
  END IF;

  v_upstream_bps := NEW.rate::numeric * 100;

  IF v_upstream_bps <> round(v_upstream_bps) THEN
    RAISE EXCEPTION
      'tax_rate % carries rate %, which is not a whole number of basis points. uBid holds the ruled rate as an integer and will not round a tax RATE.',
      NEW.id, NEW.rate
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF v_upstream_bps <> v_rate_bps THEN
    RAISE EXCEPTION
      'tax_rate % is % bps but the ACTIVE policy for scope % ruled % bps. The invoice and the ruling must say the same thing; refusing to pick one.',
      NEW.id, v_upstream_bps, v_scope, v_rate_bps
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NULL;
END;
$$;

-- ─────────────────────────────────────────────────────────────────────────
-- Rule two: an ACTIVE ruling must have something real behind it.
--
-- `ubid_tp_active_is_materialised_ck` in the PH migration asks only that the
-- two id columns be NOT NULL, which accepts a rate id that was never a rate
-- and survives a later soft-delete of the real one. A CHECK cannot look at
-- another table, so existence and liveness are checked here, and the ids are
-- additionally made real foreign keys further down.
-- ─────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ubid_tax_policy_active_is_chargeable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_rate          real;
  v_rate_region   text;
  v_upstream_bps  numeric;
BEGIN
  IF NEW.state <> 'ACTIVE' THEN
    RETURN NULL;
  END IF;

  IF to_regclass('public.tax_region') IS NULL
     OR to_regclass('public.tax_rate') IS NULL THEN
    RAISE EXCEPTION
      'ubid_tax_policy %/% cannot be ACTIVE on a database with no Medusa tax schema: there is nothing here that could charge.',
      NEW.jurisdiction, NEW.scope
      USING ERRCODE = 'restrict_violation';
  END IF;

  PERFORM 1 FROM tax_region
   WHERE id = NEW.medusa_tax_region_id AND deleted_at IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'ubid_tax_policy %/% is ACTIVE but names tax_region %, which does not exist or is soft-deleted. With no live parent region @medusajs/tax returns no tax lines for any address in the jurisdiction, before a rate is ever consulted.',
      NEW.jurisdiction, NEW.scope, NEW.medusa_tax_region_id
      USING ERRCODE = 'restrict_violation';
  END IF;

  SELECT rate, tax_region_id INTO v_rate, v_rate_region
    FROM tax_rate
   WHERE id = NEW.medusa_tax_rate_id AND deleted_at IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'ubid_tax_policy %/% is ACTIVE but names tax_rate %, which does not exist or is soft-deleted. ACTIVE means money is being charged; a rate that is not there charges nothing while the record claims otherwise.',
      NEW.jurisdiction, NEW.scope, NEW.medusa_tax_rate_id
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF v_rate IS NULL THEN
    RAISE EXCEPTION
      'ubid_tax_policy %/% is ACTIVE but tax_rate % carries a NULL rate, which the system tax provider applies as zero.',
      NEW.jurisdiction, NEW.scope, NEW.medusa_tax_rate_id
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF NOT ubid_tax_region_is_within(v_rate_region, NEW.medusa_tax_region_id) THEN
    RAISE EXCEPTION
      'ubid_tax_policy %/% names tax_rate %, which belongs to tax region % — not to % nor to a province beneath it. That rate would never be applied to an address in this jurisdiction.',
      NEW.jurisdiction, NEW.scope, NEW.medusa_tax_rate_id, v_rate_region,
      NEW.medusa_tax_region_id
      USING ERRCODE = 'restrict_violation';
  END IF;

  v_upstream_bps := v_rate::numeric * 100;

  IF v_upstream_bps <> round(v_upstream_bps) THEN
    RAISE EXCEPTION
      'ubid_tax_policy %/% names tax_rate %, whose rate % is not a whole number of basis points.',
      NEW.jurisdiction, NEW.scope, NEW.medusa_tax_rate_id, v_rate
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF v_upstream_bps <> NEW.rate_bps THEN
    RAISE EXCEPTION
      'ubid_tax_policy %/% ruled % bps but names tax_rate %, which is % bps. The ruling and the rate that will actually be charged must agree.',
      NEW.jurisdiction, NEW.scope, NEW.rate_bps, NEW.medusa_tax_rate_id,
      v_upstream_bps
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS ubid_tax_policy_active_is_chargeable_trg ON ubid_tax_policy;
CREATE CONSTRAINT TRIGGER ubid_tax_policy_active_is_chargeable_trg
  AFTER INSERT OR UPDATE ON ubid_tax_policy
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ubid_tax_policy_active_is_chargeable();

-- ─────────────────────────────────────────────────────────────────────────
-- Rule three: the region an ACTIVE policy stands on may not vanish under it.
-- A soft-deleted managed region is upstream's first silent-zero path, reached
-- before any rate is read.
-- ─────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ubid_tax_region_needed_by_policy()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_region_id     text;
  v_active_count  integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_region_id := OLD.id;
  ELSIF NEW.deleted_at IS NULL THEN
    RETURN NULL;
  ELSE
    v_region_id := NEW.id;
  END IF;

  SELECT count(*) INTO v_active_count
    FROM ubid_tax_policy
   WHERE state = 'ACTIVE' AND medusa_tax_region_id = v_region_id;

  IF v_active_count > 0 THEN
    RAISE EXCEPTION
      'tax_region % is named by an ACTIVE ubid_tax_policy and cannot be removed. Without a live parent region @medusajs/tax returns no tax lines at all for every address in the jurisdiction, and raises nothing. Move the policy out of ACTIVE in the same transaction.',
      v_region_id
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NULL;
END;
$$;

-- ─────────────────────────────────────────────────────────────────────────
-- Attaching the two upstream-table triggers, and turning the policy's id
-- columns into real references.
--
-- Guarded by to_regclass for the same reason the PH migration guards its
-- INSERT: ops/ migrations are applied to scratch databases carrying no Medusa
-- schema. Where there is no tax_rate there is nothing that could charge, so
-- there is nothing to govern — and `ubid_tax_policy_active_is_chargeable`
-- refuses ACTIVE outright on such a database rather than letting the absence
-- read as permission.
-- ─────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF to_regclass('public.tax_rate') IS NULL
     OR to_regclass('public.tax_region') IS NULL THEN
    RAISE NOTICE 'tax_rate/tax_region absent — uBid tax governance triggers not attached (no Medusa schema here)';
    RETURN;
  END IF;

  DROP TRIGGER IF EXISTS ubid_tax_rate_needs_active_policy_trg ON tax_rate;
  CREATE CONSTRAINT TRIGGER ubid_tax_rate_needs_active_policy_trg
    AFTER INSERT OR UPDATE OR DELETE ON tax_rate
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION ubid_tax_rate_needs_active_policy();

  DROP TRIGGER IF EXISTS ubid_tax_region_needed_by_policy_trg ON tax_region;
  CREATE CONSTRAINT TRIGGER ubid_tax_region_needed_by_policy_trg
    AFTER UPDATE OR DELETE ON tax_region
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION ubid_tax_region_needed_by_policy();

  -- Existence, declared. The triggers above also enforce liveness, which a
  -- foreign key cannot see; the keys are here so that a dropped trigger still
  -- leaves "ACTIVE names a rate that was never a rate" impossible. Deferred
  -- like the triggers, so that the order of the two writes inside an
  -- activation transaction is nobody's business but the writer's.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'ubid_tp_rate_fk'
       AND conrelid = 'public.ubid_tax_policy'::regclass
  ) THEN
    ALTER TABLE ubid_tax_policy
      ADD CONSTRAINT ubid_tp_rate_fk
      FOREIGN KEY (medusa_tax_rate_id) REFERENCES tax_rate(id)
      DEFERRABLE INITIALLY DEFERRED;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'ubid_tp_region_fk'
       AND conrelid = 'public.ubid_tax_policy'::regclass
  ) THEN
    ALTER TABLE ubid_tax_policy
      ADD CONSTRAINT ubid_tp_region_fk
      FOREIGN KEY (medusa_tax_region_id) REFERENCES tax_region(id)
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

-- An id of 'nope' satisfied the original NOT NULL test. A blank or whitespace
-- id satisfies a foreign key no better, so the schema refuses those too.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'ubid_tp_active_ids_are_substantive_ck'
       AND conrelid = 'public.ubid_tax_policy'::regclass
  ) THEN
    ALTER TABLE ubid_tax_policy
      ADD CONSTRAINT ubid_tp_active_ids_are_substantive_ck CHECK (
        state <> 'ACTIVE' OR (
          length(btrim(coalesce(medusa_tax_rate_id, ''))) > 0
          AND length(btrim(coalesce(medusa_tax_region_id, ''))) > 0
        )
      );
  END IF;
END $$;

COMMIT;
