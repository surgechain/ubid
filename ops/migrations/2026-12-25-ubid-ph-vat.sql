-- uBid Philippine VAT — the mechanism, not the policy.
--
-- Why this exists. The live database has seven tax regions (de, dk, es, fr,
-- gb, it, se — every one of them seeded by apps/api/src/scripts/seed.ts from
-- an upstream European country list) and ZERO tax rates. There is no `ph` tax
-- region at all, even though `region` holds a Philippines region with
-- automatic_taxes = true and 84 of 222 order addresses are country_code 'ph'.
-- Every one of the 111 orders carries zero tax lines.
--
-- Zero rates is not a configuration gap that fails loudly. Upstream
-- @medusajs/tax 2.18.0 resolves it to silence twice over:
--
--   * tax-module-service.js:176 — `if (!parentRegion) { return [] }`. No `ph`
--     tax region means no tax lines, no error, no log.
--   * a region that exists with no rate yields an empty `applicableRates`,
--     so getTaxLines returns [] for that item. Also no error.
--
-- Both paths render as "₱0.00 VAT" on an invoice, which is indistinguishable
-- from a correct zero-rated sale. That is the exposure.
--
-- What this migration does and does not do. It creates the `ph` tax region —
-- a geographic fact, not a ruling — and the uBid record that holds the
-- RULINGS the owner has not yet made. It deliberately does NOT create a
-- tax_rate: the percentage, the inclusive/exclusive question, the registration
-- status and TIN, who the statutory taxpayer is, and which goods are
-- zero-rated or exempt are all owner decisions. The policy rows are seeded in
-- state UNRULED with every ruled field NULL, and the CHECK constraints below
-- make it impossible to move a policy to RULED or ACTIVE while any of them is
-- still missing. The system therefore refuses to charge VAT rather than
-- guessing a rate — which is the only safe default, because a guessed rate is
-- a misdeclaration and a guessed zero is the silence described above.
--
-- Additive only. The single statement that touches an upstream Medusa table is
-- one guarded INSERT of a country row into tax_region; no upstream table is
-- altered, and no tax_rate is written by this file.

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────
-- The ruling record. One row per (jurisdiction, scope). uBid-owned; upstream
-- tax_rate carries no notion of "we have not decided yet", and a NULL rate in
-- tax_rate.rate is read by the system provider as `r.rate || 0` — zero tax.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_tax_policy (
  jurisdiction        text NOT NULL,
  -- Scope, not product classification. Which GOODS fall in each scope is a
  -- separate ruling; this table only says what each scope charges once ruled.
  scope               text NOT NULL,
  state               text NOT NULL DEFAULT 'UNRULED',

  -- Basis points, never a float. 12% is 1200. `tax_rate.rate` upstream is
  -- `real` (4-byte float) — storing the authoritative figure as an integer
  -- here means the number the owner ruled is never a float anywhere in uBid.
  rate_bps            integer,

  -- Whether the displayed price already contains the VAT. This is the single
  -- highest-consequence field in the table: see the note at the foot of this
  -- file on what each mode does to the commission base and to the ledger.
  pricing_mode        text,

  -- Who remits. On a marketplace this is not obvious and it is not ours to
  -- assume: the answer changes who the invoice is issued by.
  statutory_taxpayer  text,
  registration_state  text,
  tin                 text,

  -- The link to the upstream row, written only when the policy is activated.
  -- Its presence is what distinguishes "ruled on paper" from "charging".
  medusa_tax_rate_id  text,
  medusa_tax_region_id text,

  -- Provenance of the ruling. A rate with no cited authority is a guess with
  -- a confident face, so ACTIVE cannot be reached without one.
  ruling_ref          text,
  ruled_by            text,
  ruled_at            timestamptz,
  notes               text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_tp_pk PRIMARY KEY (jurisdiction, scope),

  CONSTRAINT ubid_tp_state_ck
    CHECK (state IN ('UNRULED','RULED','ACTIVE','SUSPENDED')),
  CONSTRAINT ubid_tp_scope_ck
    CHECK (scope IN ('STANDARD','ZERO_RATED','EXEMPT')),
  CONSTRAINT ubid_tp_pricing_mode_ck
    CHECK (pricing_mode IS NULL OR pricing_mode IN ('INCLUSIVE','EXCLUSIVE')),
  CONSTRAINT ubid_tp_taxpayer_ck
    CHECK (statutory_taxpayer IS NULL
           OR statutory_taxpayer IN ('MARKETPLACE','SELLER')),
  CONSTRAINT ubid_tp_registration_ck
    CHECK (registration_state IS NULL
           OR registration_state IN ('UNKNOWN','NOT_REGISTERED','VAT_REGISTERED','NON_VAT')),

  -- A rate outside 0–100% is a typo, and a negative one is a refund pretending
  -- to be a tax.
  CONSTRAINT ubid_tp_rate_range_ck
    CHECK (rate_bps IS NULL OR (rate_bps >= 0 AND rate_bps <= 10000)),

  -- The load-bearing constraint. UNRULED must carry no number: a policy that
  -- is undecided but has a rate sitting in it is exactly how a placeholder
  -- becomes production. No code path can write that state.
  CONSTRAINT ubid_tp_unruled_is_empty_ck CHECK (
    state <> 'UNRULED' OR (
      rate_bps IS NULL AND pricing_mode IS NULL
      AND statutory_taxpayer IS NULL AND registration_state IS NULL
      AND tin IS NULL AND medusa_tax_rate_id IS NULL
      AND ruled_at IS NULL
    )
  ),

  -- And its mirror. RULED is a claim that every decision has been made; it
  -- cannot be reached with a decision still outstanding.
  CONSTRAINT ubid_tp_ruled_is_complete_ck CHECK (
    state NOT IN ('RULED','ACTIVE') OR (
      rate_bps IS NOT NULL AND pricing_mode IS NOT NULL
      AND statutory_taxpayer IS NOT NULL
      AND registration_state IS NOT NULL
      AND tin IS NOT NULL AND length(btrim(tin)) > 0
      AND ruling_ref IS NOT NULL AND length(btrim(ruling_ref)) > 0
      AND ruled_by IS NOT NULL AND length(btrim(ruled_by)) > 0
      AND ruled_at IS NOT NULL
    )
  ),

  -- ACTIVE means money is actually being charged, which requires the upstream
  -- row to exist. Without this a policy could read ACTIVE while getTaxLines
  -- still returns [] — the silent-zero failure this migration exists to end.
  CONSTRAINT ubid_tp_active_is_materialised_ck CHECK (
    state <> 'ACTIVE' OR (
      medusa_tax_rate_id IS NOT NULL AND medusa_tax_region_id IS NOT NULL
    )
  ),

  -- Definitional, not a ruling: a zero-rated supply is taxed at zero. Which
  -- supplies are zero-rated remains entirely the owner's call.
  CONSTRAINT ubid_tp_zero_rated_is_zero_ck CHECK (
    scope <> 'ZERO_RATED' OR rate_bps IS NULL OR rate_bps = 0
  ),
  CONSTRAINT ubid_tp_exempt_is_zero_ck CHECK (
    scope <> 'EXEMPT' OR rate_bps IS NULL OR rate_bps = 0
  ),

  CONSTRAINT ubid_tp_jurisdiction_ck CHECK (length(btrim(jurisdiction)) > 0)
);

CREATE INDEX IF NOT EXISTS ubid_tp_state_idx ON ubid_tax_policy (state);

-- The three Philippine scopes, all undecided. Re-running this file never
-- resets a ruling the owner has since made.
INSERT INTO ubid_tax_policy (jurisdiction, scope, state, notes) VALUES
  ('PH', 'STANDARD',   'UNRULED',
   'Rate, pricing mode, taxpayer, registration status and TIN are all unruled. uBid refuses to compute VAT until they are set.'),
  ('PH', 'ZERO_RATED', 'UNRULED',
   'Which supplies are zero-rated is unruled. Scope exists so the ruling has somewhere to land.'),
  ('PH', 'EXEMPT',     'UNRULED',
   'Which supplies are VAT-exempt is unruled. Exempt differs from zero-rated in input-VAT treatment; both are owner rulings.')
ON CONFLICT (jurisdiction, scope) DO NOTHING;

-- ─────────────────────────────────────────────────────────────────────────
-- The `ph` tax region. Guarded, because ops/ migrations also run against
-- scratch databases that have no Medusa schema, and because the upstream
-- table is not ours to assume into existence.
--
-- A region alone charges nothing (there is still no rate), but without it
-- tax-module-service.js:176 returns [] before any rate is even looked up —
-- so no amount of correct rate configuration could ever take effect.
-- ─────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  v_region_id text;
BEGIN
  IF to_regclass('public.tax_region') IS NULL THEN
    RAISE NOTICE 'tax_region absent — skipping PH tax region (no Medusa schema here)';
    RETURN;
  END IF;

  SELECT id INTO v_region_id
    FROM tax_region
   WHERE country_code = 'ph' AND province_code IS NULL AND deleted_at IS NULL;

  IF v_region_id IS NULL THEN
    -- Idempotency comes from the SELECT above, which finds an existing PH
    -- region and skips this branch entirely; upstream's partial unique index
    -- IDX_tax_region_unique_country_nullable_province is the backstop if two
    -- applies ever race. The id is a fixed string rather than a generated one
    -- only so the row is recognisable as uBid-created in a table where every
    -- other id is a ULID from the seed script — it is not what prevents a
    -- duplicate, and nothing should be built on the assumption that it is.
    v_region_id := 'txreg_ubid_ph';

    INSERT INTO tax_region (id, country_code, province_code, parent_id, provider_id, metadata, created_by)
    VALUES (
      v_region_id, 'ph', NULL, NULL,
      -- tp_system is the only provider installed (tax_provider holds exactly
      -- one row) and apps/medusa-config.ts registers no override, so the
      -- system provider in @medusajs/tax/dist/providers/system.js is what will
      -- turn rates into tax lines.
      (SELECT id FROM tax_provider WHERE id = 'tp_system' AND deleted_at IS NULL),
      jsonb_build_object(
        'ubid_managed', true,
        'ubid_note', 'Created by ops/migrations/2026-12-25-ubid-ph-vat.sql. Carries no tax_rate: the rate is an unruled owner decision recorded in ubid_tax_policy.'
      ),
      'ubid:2026-12-25-ubid-ph-vat'
    )
    ON CONFLICT DO NOTHING;
  END IF;

  -- Point the policy rows at the region without claiming they are ruled. The
  -- unruled CHECK permits medusa_tax_region_id while forbidding a rate id,
  -- which is the distinction that matters: the geography is known, the tax
  -- is not.
  UPDATE ubid_tax_policy
     SET medusa_tax_region_id = v_region_id, updated_at = now()
   WHERE jurisdiction = 'PH' AND medusa_tax_region_id IS DISTINCT FROM v_region_id;
END $$;

-- ─────────────────────────────────────────────────────────────────────────
-- A note the next person needs, recorded here because it constrains the
-- ruling itself rather than the schema.
--
-- INCLUSIVE and EXCLUSIVE are not two presentations of one number. Upstream
-- @medusajs/utils/dist/totals/line-item/index.js computes, for an inclusive
-- item, `subtotal = unit_price * qty / (1 + rate)` — so `item.subtotal` becomes
-- the NET amount. Commission bases on exactly that field
-- (packages/core/src/modules/commission/service.ts:211), which means switching
-- PH to inclusive pricing silently shrinks every commission base by 1/(1+rate)
-- with no change to the commission module at all.
--
-- Worse, neither `subtotal` nor `tax_total` is rounded to the currency's
-- minor unit by upstream: BigNumber keeps full precision and serialises it
-- (big-number.js toJSON). ₱99.99 at 12% exclusive yields tax_total 11.9988,
-- and apps/api/src/lib/ubid-ledger/allocation.ts:94 calls
-- `toMinor(i.tax_total, currency)`, which refuses any value carrying more
-- precision than a centavo. Turning on a nonzero rate therefore makes ledger
-- allocation throw MoneyPrecisionError on most orders — loudly, which is the
-- correct failure, but it must be expected rather than discovered in
-- production. apps/api/src/lib/ubid-tax/invariants.ts asserts this before any
-- rate is activated. Neither the ledger nor commission is modified here.
-- ─────────────────────────────────────────────────────────────────────────

COMMIT;
