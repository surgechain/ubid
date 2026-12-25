-- uBid tax governance, part two — closing the three update holes, and saying
-- out loud what applying any of this does to the Philippines.
--
-- 2026-12-25-ubid-tax-governance.sql claims, in its own header, that there is
-- "no committed state where an ACTIVE policy points at a drifted rate". That is
-- true of INSERT, of soft-delete, of hard-delete, of a rate edit and of a
-- region soft-delete. It is false of three UPDATEs, each reachable from one
-- Admin API call:
--
--   1. `UPDATE tax_rate SET is_default = false WHERE id = <the ACTIVE rate>`.
--      Trigger one only ever looked at `deleted_at`. Upstream's candidate query
--      is `is_default = true OR <rules match>` (@medusajs/tax 2.18.0,
--      tax-module-service.js:56), so a non-default rate carrying no rules is
--      never applied to anything: the policy reads ACTIVE at 12% while every
--      cart is invoiced at ₱0.00. `AdminUpdateTaxRate` accepts `is_default`.
--
--   2. `UPDATE tax_rate SET tax_region_id = <some region uBid does not govern>`.
--      Trigger one bailed out at the "is this region managed?" early return
--      before it ever compared the new region against the one the policy names,
--      and trigger two does not re-fire because it is attached to
--      ubid_tax_policy, which nobody touched. The ACTIVE PH policy ends up
--      naming a rate that lives in the GB region and applies to no PH address.
--
--   3. `UPDATE tax_region SET metadata = '{}' WHERE id = 'txreg_ubid_ph'`.
--      `AdminUpdateTaxRegion` accepts `metadata`. Trigger three fired only on
--      `deleted_at` and DELETE, so this committed — and because governance was
--      keyed ONLY on `metadata->>'ubid_managed'`, every rule in part one became
--      a no-op for every rate on the PH region at once. An admin could then add
--      a 0% product rule with no ruling anywhere. Note that the application
--      half never agreed with the DDL on this point: apps/api/src/lib/ubid-tax
--      keys governance on the existence of a `ubid_tax_policy` row, not on the
--      metadata marker, so the two guards disagreed about what "governed" means
--      and the weaker definition was the one in the database.
--
-- Three fixes, and no new policy. Nothing here rules a rate, a pricing mode, a
-- TIN, a registration status or an exempt treatment; this file creates no
-- tax_rate and activates nothing. It replaces two trigger FUNCTIONS and one
-- helper function in place — the triggers themselves already fire on every
-- UPDATE of the tables concerned, so no trigger is created, dropped or
-- re-attached and nothing needs the to_regclass guard that part one's DO block
-- needed.
--
-- ── Applying this is not free: read before you run it ─────────────────────
--
-- A live sales region "Philippines" exists (PHP, countries = {ph},
-- automatic_taxes = true). createCartWorkflow auto-fills
-- `shipping_address.country_code` from a single-country region
-- (@medusajs/core-flows create-carts.js:39) and then runs
-- updateTaxLinesWorkflow, which is governed. So from the moment
-- 2026-12-25-ubid-ph-vat.sql has been applied, with STANDARD still UNRULED,
-- EVERY PH cart creation and every update-cart that sets a PH address is
-- refused — not merely a failed checkout: no PH buyer can open a cart at all.
-- The refusal is now a MedusaError of type NOT_ALLOWED, so the buyer and the
-- operator get HTTP 400 with the real message and a reason code instead of the
-- 500 "An unknown error occurred." that a bare Error produced; it is legible,
-- but it is still a closed storefront.
--
-- Therefore: the PH VAT migrations belong INSIDE the activation window, not
-- ahead of it. Apply 2026-12-25-ubid-ph-vat.sql, this file and part one, record
-- the rulings and run the activation transaction as one operation, or accept
-- that PH is down between the first and the last.
--
-- ── What DDL cannot do ────────────────────────────────────────────────────
--
-- These are triggers owned by the `mercur` role, which is the role the
-- application connects as. That role can `ALTER TABLE tax_rate DISABLE TRIGGER`
-- (the test suite does exactly this, deliberately, to prove the application-side
-- checks are independent) and can `TRUNCATE tax_rate CASCADE`, which takes
-- ubid_tax_policy with it and fires no row trigger. DDL enforcement stops a
-- mistake and an Admin API call; it does not stop a determined superuser or an
-- owner with a psql prompt. The application-side refusals in
-- apps/api/src/lib/ubid-tax are the other half for that reason, not as
-- duplication.
--
-- Additive only, and applied to no database by this commit.

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────
-- Hole 3, first half: what "governed" means.
--
-- Part one keyed governance on `metadata->>'ubid_managed'`, a field the Admin
-- API lets anyone overwrite. The ruling record itself is the better key and is
-- already what the application uses: a region named by ANY `ubid_tax_policy`
-- row — in any state, UNRULED included — is a region uBid governs, because the
-- existence of that row is the act of opting the jurisdiction in.
--
-- The metadata marker is kept as a second, independent way in: a region may be
-- marked managed before any policy names it (part one's PH migration writes the
-- marker and the policy pointer in the same transaction, in that order), and a
-- rate created in that window must still be refused.
--
-- Inheritance down the province tree is unchanged: upstream resolves a province
-- rate under its parent country region, so a province rate beneath a governed
-- country is just as chargeable and just as governed.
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
  SELECT bool_or(
           coalesce(a.metadata ->> 'ubid_managed', '') = 'true'
           OR EXISTS (
             SELECT 1 FROM ubid_tax_policy p
              WHERE p.medusa_tax_region_id = a.id
           )
         )
    INTO v_managed
    FROM ancestry a;

  RETURN coalesce(v_managed, false);
END;
$$;

-- ─────────────────────────────────────────────────────────────────────────
-- Holes 1 and 2: an ACTIVE policy's rate must stay chargeable AS RULED.
--
-- The structural change is that everything an ACTIVE policy requires of its
-- rate is now checked FIRST, before the managed-region early return, and for
-- every ACTIVE policy naming the row rather than for one picked arbitrarily by
-- a `SELECT ... INTO` with no STRICT. An ACTIVE policy naming this rate is
-- reason enough to check it; whether the row's CURRENT region happens to be
-- governed is not, because moving it to an ungoverned region is itself one of
-- the attacks.
--
-- The five requirements, each the difference between "ACTIVE at 12%" and
-- "actually charges 12%":
--
--   * not soft-deleted   — @medusajs/tax drops deleted rates from applicableRates
--   * is_default         — a non-default rate with no rules is never applied
--   * rate IS NOT NULL   — the system provider reads NULL as `r.rate || 0`
--   * region within the policy's region — otherwise it applies to no address
--     in the jurisdiction
--   * basis points agree — the invoice and the ruling must say one thing
--
-- Everything below the loop is part one's text, unchanged: the staged-row
-- early return, the managed-region early return, the NULL-rate refusal for a
-- live managed rate, and the "no ACTIVE policy names this" refusal that makes a
-- rate on a governed region impossible without a ruling.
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
  v_policy        record;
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

  -- Every ACTIVE policy that names this row, checked individually. One rate id
  -- can be named by more than one scope, and a trigger that checks whichever
  -- the planner returned first checks nothing in particular.
  FOR v_policy IN
    SELECT jurisdiction, scope, rate_bps, medusa_tax_region_id
      FROM ubid_tax_policy
     WHERE state = 'ACTIVE' AND medusa_tax_rate_id = NEW.id
  LOOP
    -- An ACTIVE policy's rate may not quietly become unusable underneath it.
    -- This is the admin soft-delete, which no foreign key can see.
    IF NEW.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION
        'tax_rate % is named by an ACTIVE ubid_tax_policy and cannot be soft-deleted. @medusajs/tax drops deleted rates from applicableRates, so the policy would read ACTIVE while getTaxLines returned an empty list. Suspend the policy in the same transaction instead.',
        NEW.id
        USING ERRCODE = 'restrict_violation';
    END IF;

    IF NOT NEW.is_default THEN
      RAISE EXCEPTION
        'tax_rate % is named by the ACTIVE ubid_tax_policy %/% and cannot have is_default cleared. @medusajs/tax selects candidate rates with `is_default = true OR <rules match>`, so a non-default rate carrying no rules is applied to nothing: the ruling would read ACTIVE at % bps while every invoice in the jurisdiction showed no VAT at all. Suspend the policy in the same transaction instead.',
        NEW.id, v_policy.jurisdiction, v_policy.scope, v_policy.rate_bps
        USING ERRCODE = 'restrict_violation';
    END IF;

    IF NEW.rate IS NULL THEN
      RAISE EXCEPTION
        'tax_rate % is named by the ACTIVE ubid_tax_policy %/% and cannot be given a NULL rate, which the system tax provider applies as zero.',
        NEW.id, v_policy.jurisdiction, v_policy.scope
        USING ERRCODE = 'restrict_violation';
    END IF;

    IF NOT ubid_tax_region_is_within(NEW.tax_region_id, v_policy.medusa_tax_region_id) THEN
      RAISE EXCEPTION
        'tax_rate % cannot be moved to tax region %: the ACTIVE ubid_tax_policy %/% names region %, and a rate outside that region and its provinces is never applied to an address in the jurisdiction. The policy would read ACTIVE while charging nothing. Move the policy out of ACTIVE in the same transaction.',
        NEW.id, NEW.tax_region_id, v_policy.jurisdiction, v_policy.scope,
        v_policy.medusa_tax_region_id
        USING ERRCODE = 'restrict_violation';
    END IF;

    v_upstream_bps := NEW.rate::numeric * 100;

    IF v_upstream_bps <> round(v_upstream_bps) THEN
      RAISE EXCEPTION
        'tax_rate % carries rate %, which is not a whole number of basis points. uBid holds the ruled rate as an integer and will not round a tax RATE.',
        NEW.id, NEW.rate
        USING ERRCODE = 'restrict_violation';
    END IF;

    IF v_upstream_bps <> v_policy.rate_bps THEN
      RAISE EXCEPTION
        'tax_rate % is % bps but the ACTIVE policy for scope % ruled % bps. The invoice and the ruling must say the same thing; refusing to pick one.',
        NEW.id, v_upstream_bps, v_policy.scope, v_policy.rate_bps
        USING ERRCODE = 'restrict_violation';
    END IF;
  END LOOP;

  -- A soft-deleted rate on a governed region is a staged row, not a charge:
  -- upstream filters it out of applicableRates, so it charges nothing and
  -- needs no ruling. (A soft-deleted rate that an ACTIVE policy still names
  -- was already refused in the loop above.)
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
-- Hole 3, second half: a governed region may not be quietly un-governed.
--
-- The trigger already fires on every UPDATE of tax_region, so this is a
-- function replacement and nothing more. What it adds: an UPDATE that clears
-- the `ubid_managed` marker on a region some `ubid_tax_policy` row names is
-- refused, in any policy state. UNRULED matters most of the three — that is
-- precisely the state in which un-managing the region would let an admin add
-- any rate at all with no ruling behind it, which is the behaviour this whole
-- lane exists to end.
--
-- Widening `ubid_tax_region_is_managed` above already means clearing the marker
-- no longer disables anything while a policy row points at the region. This is
-- the second lock on the same door: it refuses the write itself, so the two
-- definitions of "governed" cannot drift apart again without someone noticing.
-- The way to genuinely release a region is to drop the policy rows that name
-- it, which is a deliberate act with a name.
--
-- The removal half below is part one's, unchanged: a soft-deleted or deleted
-- region under an ACTIVE policy is upstream's first silent-zero path, reached
-- before any rate is read.
-- ─────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ubid_tax_region_needed_by_policy()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_region_id     text;
  v_active_count  integer;
  v_policy_count  integer;
  v_was_marked    boolean;
  v_is_marked     boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_region_id := OLD.id;
  ELSE
    v_region_id := NEW.id;

    IF NEW.deleted_at IS NULL THEN
      v_was_marked := coalesce(OLD.metadata ->> 'ubid_managed', '') = 'true';
      v_is_marked  := coalesce(NEW.metadata ->> 'ubid_managed', '') = 'true';

      IF v_was_marked AND NOT v_is_marked THEN
        SELECT count(*) INTO v_policy_count
          FROM ubid_tax_policy
         WHERE medusa_tax_region_id = v_region_id;

        IF v_policy_count > 0 THEN
          RAISE EXCEPTION
            'tax_region % is named by % ubid_tax_policy row(s) and its ubid_managed marker cannot be cleared. Clearing it is how a governed region stops being governed: every rate on it, including a 0%% rule nobody ruled, would be accepted without a ruling. Delete the policy rows that name this region if the jurisdiction is genuinely leaving uBid governance.',
            v_region_id, v_policy_count
            USING ERRCODE = 'restrict_violation';
        END IF;
      END IF;

      RETURN NULL;
    END IF;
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

COMMIT;
