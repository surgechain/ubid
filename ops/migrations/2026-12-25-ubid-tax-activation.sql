-- uBid tax activation — the single deliberate act.
--
-- ⛔ THIS FILE RULES NOTHING. Every value it writes arrives as a parameter the
-- operator supplies on the command line. There is no default rate, no default
-- pricing mode, no default TIN and no default registration status anywhere in
-- it: each parameter starts as the sentinel `__RULE_ME__`, and the first
-- statements below refuse to proceed while any of them still carries it. 12%
-- appears nowhere in this file. It is a test fixture in
-- apps/api/src/lib/ubid-tax/__tests__ and nothing else.
--
-- ── What problem this solves ──────────────────────────────────────────────
--
-- Three migrations are written, tested and deliberately UNAPPLIED, recorded
-- WITHHELD in ubid_migration:
--
--   2026-12-25-ubid-ph-vat.sql
--   2026-12-25-ubid-tax-governance.sql
--   2026-12-25-ubid-tax-governance-2.sql
--
-- Applying them is not a schema change with no behaviour attached. A live sales
-- region "Philippines" exists (PHP, countries = {ph}, automatic_taxes = true);
-- createCartWorkflow auto-fills `shipping_address.country_code` from a
-- single-country region (@medusajs/core-flows create-carts.js:39) and then runs
-- updateTaxLinesWorkflow, whose setTaxLineContext hook is governed by
-- apps/api/src/lib/ubid-tax. The moment `ubid_tax_policy` exists with PH
-- STANDARD in state UNRULED, every PH cart CREATION is refused — not merely
-- checkout. The refusal is now a MedusaError of type NOT_ALLOWED, so a buyer
-- and an operator get HTTP 400 with the real reason and a machine-readable
-- reason code instead of `500 "An unknown error occurred."`. Legible, and still
-- a closed storefront.
--
-- So the schema half and the ruling half must land in ONE transaction. There
-- must be no committed state in which a jurisdiction is governed and unruled.
-- The deferrable constraint triggers added by the governance migrations already
-- require the ACTIVE policy row and its upstream tax_rate row to appear
-- together; this file makes "together with the DDL as well" the supported path
-- rather than something an operator has to know.
--
-- ── Why this file does not \i the three migrations itself ─────────────────
--
-- Because each of them opens with `BEGIN;` and ends with `COMMIT;`. psql
-- executes an included file statement by statement in the caller's session, so
-- an inner `COMMIT` ends the OUTER transaction — which would commit
-- `ubid_tax_policy` with PH UNRULED and open exactly the outage window this
-- file exists to close. Those three files are not edited by this lane, so the
-- splice is done by a tool instead:
--
--   bun run ops/tax/activate.ts plan  ...    # prints the combined transaction
--   bun run ops/tax/activate.ts apply ...    # runs it, as one transaction
--
-- `plan` reads the three migrations, strips their outer BEGIN/COMMIT (refusing
-- if a file does not have exactly one of each at top level), and splices the
-- ACTIVATION BODY below between them and a single COMMIT. The body between the
-- markers is the one source of truth for the ruling half: both the psql path
-- and the `apply` path run the same text.
--
-- Run standalone — `psql -f` with the -v parameters — this file performs the
-- ruling half on its own, as one transaction, on a database where the three
-- migrations are ALREADY applied. That is the re-activation and
-- scope-by-scope path, not the first one.
--
-- ── Prerequisites ─────────────────────────────────────────────────────────
--
--   * ops/migrations/2026-12-25-ubid-migration-ledger.sql applied (this file
--     records the three migrations as APPLIED in ubid_migration; without that
--     table the activation refuses, which is correct — an operator who has not
--     got the ledger should not be activating VAT).
--   * bun run ops/tax/preflight.ts --rate-bps <n> --mode <MODE>  reports
--     NO OUTAGE. It names which jurisdictions would become governed, whether
--     each has a RULED policy, and how many live prices would make
--     apps/api/src/lib/ubid-ledger/money.ts throw MoneyPrecisionError at the
--     rate being considered. Read it before running this.
--
-- ── Parameters ────────────────────────────────────────────────────────────
--
--   -v ubid_jurisdiction=PH          ISO-3166 alpha-2, upper case
--   -v ubid_scope=STANDARD           STANDARD | ZERO_RATED | EXEMPT
--   -v ubid_rate_bps=<integer>       basis points. 0-10000. NOT SUPPLIED HERE.
--   -v ubid_pricing_mode=<MODE>      INCLUSIVE | EXCLUSIVE
--   -v ubid_statutory_taxpayer=<WHO> MARKETPLACE | SELLER
--   -v ubid_registration_state=<ST>  VAT_REGISTERED | NON_VAT | NOT_REGISTERED
--   -v ubid_tin=<tin>                the registered TIN
--   -v ubid_ruling_ref=<ref>         the authority the rate is taken from
--   -v ubid_ruled_by=<who>           the person who made the decision
--   -v ubid_tax_rate_id=<id>         id for the upstream tax_rate row
--   -v ubid_tax_rate_code=<code>     e.g. PH_VAT
--   -v ubid_tax_rate_name=<name>     e.g. 'Philippine VAT'
--
-- The upstream `tax_rate.rate` is DERIVED from ubid_rate_bps (bps / 100) and is
-- not a parameter of its own. Two parameters for one number is how a ruling and
-- an invoice come to disagree, which the governance triggers would then refuse
-- at COMMIT anyway.
--
-- ── What a failure looks like ─────────────────────────────────────────────
--
-- Everything here runs inside one transaction and every refusal aborts it, so a
-- failed activation leaves the database exactly as it was: no policy table on
-- the first run, no changed ruling on a later one, and no PH outage either way.
-- A placeholder parameter surfaces as
--   ERROR: invalid input syntax for type integer: "REFUSING: ..."
-- with the reason carried in the message. The cast is the mechanism: an
-- un-replaced parameter is not a number, and PostgreSQL has no assert().

\set ON_ERROR_STOP on

-- ─────────────────────────────────────────────────────────────────────────
-- Unset becomes the placeholder, so that a forgotten parameter is refused by
-- the sentence below rather than by `syntax error at or near ":"`. psql leaves
-- `:'x'` as literal text when x is unset, which is not a legible refusal.
--
-- This defaults the PARAMETER NAME to a sentinel. It does not default a
-- VALUE: `__RULE_ME__` is not a rate, not a mode and not a TIN, and every one
-- of them is refused below.
-- ─────────────────────────────────────────────────────────────────────────
\if :{?ubid_jurisdiction}
\else
\set ubid_jurisdiction '__RULE_ME__'
\endif
\if :{?ubid_scope}
\else
\set ubid_scope '__RULE_ME__'
\endif
\if :{?ubid_rate_bps}
\else
\set ubid_rate_bps '__RULE_ME__'
\endif
\if :{?ubid_pricing_mode}
\else
\set ubid_pricing_mode '__RULE_ME__'
\endif
\if :{?ubid_statutory_taxpayer}
\else
\set ubid_statutory_taxpayer '__RULE_ME__'
\endif
\if :{?ubid_registration_state}
\else
\set ubid_registration_state '__RULE_ME__'
\endif
\if :{?ubid_tin}
\else
\set ubid_tin '__RULE_ME__'
\endif
\if :{?ubid_ruling_ref}
\else
\set ubid_ruling_ref '__RULE_ME__'
\endif
\if :{?ubid_ruled_by}
\else
\set ubid_ruled_by '__RULE_ME__'
\endif
\if :{?ubid_tax_rate_id}
\else
\set ubid_tax_rate_id '__RULE_ME__'
\endif
\if :{?ubid_tax_rate_code}
\else
\set ubid_tax_rate_code '__RULE_ME__'
\endif
\if :{?ubid_tax_rate_name}
\else
\set ubid_tax_rate_name '__RULE_ME__'
\endif

-- >>> UBID ACTIVATION BODY BEGIN
-- Everything between these markers is the ruling half. ops/tax/activate.ts
-- extracts it verbatim and splices it into the combined transaction; do not
-- put a BEGIN, a COMMIT or a \i between the markers.

BEGIN;

-- Redundant — the governance triggers are already DEFERRABLE INITIALLY
-- DEFERRED — and stated anyway, because the whole safety property of this
-- transaction rests on the ACTIVE row and its tax_rate row being checked
-- together at COMMIT rather than as they are written.
SET CONSTRAINTS ALL DEFERRED;

-- ─────────────────────────────────────────────────────────────────────────
-- Refusal 1: the ruling record must exist.
--
-- Checked before anything references the table, so that a database without the
-- schema half gets this sentence rather than `relation "ubid_tax_policy" does
-- not exist`. In the combined transaction the three migrations have already run
-- above this point and it passes.
-- ─────────────────────────────────────────────────────────────────────────
SELECT CASE
         WHEN to_regclass('public.ubid_tax_policy') IS NULL
           THEN 'REFUSING: ubid_tax_policy does not exist. The schema half has not been applied. Use `bun run ops/tax/activate.ts apply`, which applies the three withheld migrations and this ruling in ONE transaction — applying them separately takes every PH cart out of service until a ruling is ACTIVE.'
         WHEN to_regclass('public.ubid_migration') IS NULL
           THEN 'REFUSING: ubid_migration does not exist. Apply ops/migrations/2026-12-25-ubid-migration-ledger.sql first: without it this activation cannot record that the three withheld migrations have been applied, and the next operator cannot tell applied from withheld.'
         WHEN to_regclass('public.tax_rate') IS NULL OR to_regclass('public.tax_region') IS NULL
           THEN 'REFUSING: the Medusa tax schema is absent. There is nothing here that could charge, and ubid_tax_policy_active_is_chargeable() refuses ACTIVE on such a database.'
         ELSE '0'
       END::integer AS ubid_schema_present;

-- ─────────────────────────────────────────────────────────────────────────
-- Refusal 2: no placeholder may reach a committed ruling.
--
-- Each parameter is compared against the sentinel and against empty, by text,
-- with no table involved. `rate_bps` is deliberately handled here rather than
-- left to the integer cast further down: `invalid input syntax for type
-- integer: "__RULE_ME__"` is true but says nothing about what to do next.
--
-- NOTHING IS DEFAULTED. A parameter that was never passed is not silently
-- taken as zero, as EXCLUSIVE, or as anything else: the block above turns an
-- unset parameter into the sentinel, which is neither a number nor a valid enum
-- value and is refused below with the rest.
-- ─────────────────────────────────────────────────────────────────────────
SELECT CASE
         WHEN btrim(:'ubid_jurisdiction') IN ('', '__RULE_ME__')
           THEN 'REFUSING: ubid_jurisdiction is unset or still the placeholder. Pass the ISO-3166 alpha-2 code in upper case, e.g. PH.'
         WHEN btrim(:'ubid_scope') NOT IN ('STANDARD', 'ZERO_RATED', 'EXEMPT')
           THEN 'REFUSING: ubid_scope must be STANDARD, ZERO_RATED or EXEMPT. Which GOODS fall in each scope is a separate ruling this file does not make.'
         WHEN btrim(:'ubid_rate_bps') IN ('', '__RULE_ME__')
           THEN 'REFUSING: ubid_rate_bps is unset or still the placeholder. The rate is the owner''s ruling and this file will not supply one. Pass integer basis points: a 12% rate is 1200. A zero rate is a ruling too and must be passed explicitly.'
         WHEN btrim(:'ubid_rate_bps') !~ '^[0-9]+$'
           THEN 'REFUSING: ubid_rate_bps must be a whole number of basis points, with no decimal point and no percent sign. uBid holds the ruled rate as an integer and will not round a tax RATE.'
         WHEN btrim(:'ubid_pricing_mode') NOT IN ('INCLUSIVE', 'EXCLUSIVE')
           THEN 'REFUSING: ubid_pricing_mode must be INCLUSIVE or EXCLUSIVE. This is the highest-consequence parameter in the file: INCLUSIVE makes item.subtotal the NET amount, which shrinks every commission base by 1/(1+rate) with no change to the commission module at all (packages/core/src/modules/commission/service.ts:211). There is no default.'
         WHEN btrim(:'ubid_statutory_taxpayer') NOT IN ('MARKETPLACE', 'SELLER')
           THEN 'REFUSING: ubid_statutory_taxpayer must be MARKETPLACE or SELLER. On a marketplace this is not obvious and it changes who the invoice is issued by.'
         WHEN btrim(:'ubid_registration_state') NOT IN ('VAT_REGISTERED', 'NON_VAT', 'NOT_REGISTERED')
           THEN 'REFUSING: ubid_registration_state must be VAT_REGISTERED, NON_VAT or NOT_REGISTERED. UNKNOWN is not an activation: it is the absence of this ruling.'
         WHEN btrim(:'ubid_tin') IN ('', '__RULE_ME__')
           THEN 'REFUSING: ubid_tin is unset or still the placeholder. A VAT charge is issued under a TIN.'
         WHEN btrim(:'ubid_ruling_ref') IN ('', '__RULE_ME__')
           THEN 'REFUSING: ubid_ruling_ref is unset or still the placeholder. A rate with no cited authority is a guess with a confident face.'
         WHEN btrim(:'ubid_ruled_by') IN ('', '__RULE_ME__')
           THEN 'REFUSING: ubid_ruled_by is unset or still the placeholder. A ruling with no author is hearsay.'
         WHEN btrim(:'ubid_tax_rate_id') IN ('', '__RULE_ME__')
           THEN 'REFUSING: ubid_tax_rate_id is unset or still the placeholder. It is the id of the upstream tax_rate row this activation creates.'
         WHEN btrim(:'ubid_tax_rate_code') IN ('', '__RULE_ME__')
           THEN 'REFUSING: ubid_tax_rate_code is unset or still the placeholder.'
         WHEN btrim(:'ubid_tax_rate_name') IN ('', '__RULE_ME__')
           THEN 'REFUSING: ubid_tax_rate_name is unset or still the placeholder.'
         ELSE '0'
       END::integer AS ubid_parameters_are_real;

-- A non-zero rate on a scope that is zero by definition is not a typo this file
-- will accept quietly, even though ubid_tp_zero_rated_is_zero_ck would also
-- catch it: the constraint says "0 or NULL", this says why.
SELECT CASE
         WHEN btrim(:'ubid_scope') IN ('ZERO_RATED', 'EXEMPT')
              AND (:'ubid_rate_bps')::integer <> 0
           THEN 'REFUSING: scope ' || btrim(:'ubid_scope') || ' is zero by definition and cannot carry a rate of ' || btrim(:'ubid_rate_bps') || ' bps. Which supplies fall in that scope is the ruling; the rate inside it is not.'
         WHEN (:'ubid_rate_bps')::integer > 10000
           THEN 'REFUSING: ' || btrim(:'ubid_rate_bps') || ' bps is above 100%. A rate above 100% is a typo.'
         ELSE '0'
       END::integer AS ubid_rate_is_in_range;

-- ─────────────────────────────────────────────────────────────────────────
-- Refusal 3: the jurisdiction must already be opted in, and must be opted in
-- by the migration rather than by this file.
--
-- The policy ROW is the act of bringing a jurisdiction under uBid governance
-- (apps/api/src/lib/ubid-tax/cart.ts keys governance on its existence). The row
-- is created UNRULED by 2026-12-25-ubid-ph-vat.sql, and `medusa_tax_region_id`
-- is pointed at the `ph` tax region by the same file. This activation RULES an
-- existing row; it does not invent a jurisdiction, because opting a country in
-- has consequences for every cart in it and belongs in a reviewed migration.
-- ─────────────────────────────────────────────────────────────────────────
SELECT CASE
         WHEN NOT EXISTS (
                SELECT 1 FROM ubid_tax_policy
                 WHERE jurisdiction = btrim(:'ubid_jurisdiction')
                   AND scope = btrim(:'ubid_scope')
              )
           THEN 'REFUSING: there is no ubid_tax_policy row for ' || btrim(:'ubid_jurisdiction') || '/' || btrim(:'ubid_scope') || '. The row is created UNRULED by a migration, because its mere existence puts every cart in the jurisdiction under governance. This file rules an existing row; it does not opt a country in.'
         WHEN NOT EXISTS (
                SELECT 1 FROM ubid_tax_policy p
                  JOIN tax_region r ON r.id = p.medusa_tax_region_id
                 WHERE p.jurisdiction = btrim(:'ubid_jurisdiction')
                   AND p.scope = btrim(:'ubid_scope')
                   AND r.deleted_at IS NULL
              )
           THEN 'REFUSING: ' || btrim(:'ubid_jurisdiction') || '/' || btrim(:'ubid_scope') || ' names no live tax_region. Without one @medusajs/tax returns no tax lines for every address in the jurisdiction before a rate is ever consulted (tax-module-service.js:176), so the policy would read ACTIVE and charge nothing.'
         ELSE '0'
       END::integer AS ubid_jurisdiction_is_opted_in;

-- ─────────────────────────────────────────────────────────────────────────
-- The ruling. RULED first, ACTIVE after the rate row exists — two statements so
-- that the intermediate shape is a decision on paper, which is exactly what
-- RULED means. Both are inside the one transaction, so neither is ever a
-- committed state on its own.
--
-- ON CONFLICT is not used and no row is inserted: the row is there or this
-- already refused. `ruled_at` is now() rather than a parameter, because the
-- moment a ruling was recorded is observed here and a passed-in timestamp is a
-- claim.
-- ─────────────────────────────────────────────────────────────────────────
UPDATE ubid_tax_policy
   SET state              = 'RULED',
       rate_bps           = (:'ubid_rate_bps')::integer,
       pricing_mode       = btrim(:'ubid_pricing_mode'),
       statutory_taxpayer = btrim(:'ubid_statutory_taxpayer'),
       registration_state = btrim(:'ubid_registration_state'),
       tin                = btrim(:'ubid_tin'),
       ruling_ref         = btrim(:'ubid_ruling_ref'),
       ruled_by           = btrim(:'ubid_ruled_by'),
       ruled_at           = now(),
       updated_at         = now()
 WHERE jurisdiction = btrim(:'ubid_jurisdiction')
   AND scope        = btrim(:'ubid_scope');

-- The upstream row, in the region the policy names. `rate` is derived from the
-- ruled basis points and nothing else; `is_default` is true because
-- @medusajs/tax selects candidates with `is_default = true OR <rules match>`
-- (tax-module-service.js:56) and a non-default rate carrying no rules is
-- applied to nothing — which the governance trigger also refuses, at COMMIT.
--
-- Re-activation reuses an existing id rather than duplicating it: upstream's
-- IDX_single_default_region allows one live default rate per region.
INSERT INTO tax_rate (id, rate, code, name, is_default, is_combinable, tax_region_id)
SELECT btrim(:'ubid_tax_rate_id'),
       ((:'ubid_rate_bps')::numeric / 100)::real,
       btrim(:'ubid_tax_rate_code'),
       btrim(:'ubid_tax_rate_name'),
       true,
       false,
       p.medusa_tax_region_id
  FROM ubid_tax_policy p
 WHERE p.jurisdiction = btrim(:'ubid_jurisdiction')
   AND p.scope        = btrim(:'ubid_scope')
ON CONFLICT (id) DO UPDATE
   SET rate       = EXCLUDED.rate,
       code       = EXCLUDED.code,
       name       = EXCLUDED.name,
       is_default = true,
       deleted_at = NULL;

UPDATE ubid_tax_policy
   SET state              = 'ACTIVE',
       medusa_tax_rate_id = btrim(:'ubid_tax_rate_id'),
       updated_at         = now()
 WHERE jurisdiction = btrim(:'ubid_jurisdiction')
   AND scope        = btrim(:'ubid_scope');

-- ─────────────────────────────────────────────────────────────────────────
-- Refusal 4: read back what was actually written, before COMMIT.
--
-- The deferred triggers will check the cross-table agreement at COMMIT. This
-- checks the thing they cannot: that the row this transaction believes it
-- updated is the row that changed, and that the rate the invoice will carry is
-- the rate that was ruled, in the direction the operator typed it.
-- ─────────────────────────────────────────────────────────────────────────
SELECT CASE
         WHEN NOT EXISTS (
                SELECT 1 FROM ubid_tax_policy p
                  JOIN tax_rate t ON t.id = p.medusa_tax_rate_id
                 WHERE p.jurisdiction = btrim(:'ubid_jurisdiction')
                   AND p.scope = btrim(:'ubid_scope')
                   AND p.state = 'ACTIVE'
                   AND t.deleted_at IS NULL
                   AND t.is_default
                   AND (t.rate::numeric * 100) = p.rate_bps
              )
           THEN 'REFUSING: after writing, ' || btrim(:'ubid_jurisdiction') || '/' || btrim(:'ubid_scope') || ' is not an ACTIVE policy standing on a live default tax_rate that agrees with it on the basis points. Rolling back rather than committing a ruling that does not charge what it says.'
         ELSE '0'
       END::integer AS ubid_activation_is_coherent;

-- ─────────────────────────────────────────────────────────────────────────
-- The ledger. The three withheld files stop being withheld at this COMMIT and
-- nowhere else, so this is where that is recorded — in the same transaction, so
-- the record and the fact cannot disagree.
--
-- `checksum` is left NULL: a file cannot hash itself as it runs, and the guard
-- compares only rows that carry one. `bun run ops/schema-guard/check.ts mark
-- <file> --applied --by <who>` records a checksum afterwards.
-- ─────────────────────────────────────────────────────────────────────────
INSERT INTO ubid_migration
  (filename, state, checksum, applied_at, evidence, recorded_by, note)
VALUES
  ('2026-12-25-ubid-ph-vat.sql', 'APPLIED', NULL, now(), 'APPLY',
   'ops/migrations/2026-12-25-ubid-tax-activation.sql',
   'Applied inside the activation transaction, together with the ruling that keeps the jurisdiction from being governed-and-unruled for even one committed instant.'),
  ('2026-12-25-ubid-tax-governance.sql', 'APPLIED', NULL, now(), 'APPLY',
   'ops/migrations/2026-12-25-ubid-tax-activation.sql',
   'Applied inside the activation transaction.'),
  ('2026-12-25-ubid-tax-governance-2.sql', 'APPLIED', NULL, now(), 'APPLY',
   'ops/migrations/2026-12-25-ubid-tax-activation.sql',
   'Applied inside the activation transaction.')
ON CONFLICT (filename) DO UPDATE SET
  state       = 'APPLIED',
  applied_at  = coalesce(ubid_migration.applied_at, EXCLUDED.applied_at),
  evidence    = CASE WHEN ubid_migration.state = 'WITHHELD' THEN 'APPLY' ELSE ubid_migration.evidence END,
  recorded_by = EXCLUDED.recorded_by,
  note        = EXCLUDED.note,
  updated_at  = now();

-- What was ruled, for the operator's terminal and for the record of the run.
SELECT jurisdiction, scope, state, rate_bps, pricing_mode, statutory_taxpayer,
       registration_state, ruling_ref, ruled_by, ruled_at,
       medusa_tax_rate_id, medusa_tax_region_id
  FROM ubid_tax_policy
 WHERE jurisdiction = btrim(:'ubid_jurisdiction')
 ORDER BY scope;

-- Every cross-table rule in the governance migrations is checked HERE, on this
-- COMMIT, not on the statements above. If any of them objects, the whole
-- transaction — the DDL, the ruling, the rate row and the ledger — rolls back
-- together and the storefront never saw a governed-and-unruled jurisdiction.
COMMIT;

-- <<< UBID ACTIVATION BODY END

-- ─────────────────────────────────────────────────────────────────────────
-- After COMMIT, two things are true that were not true before, and only one of
-- them is good news:
--
--   1. PH carts are taxed at the ruled rate.
--   2. apps/api/src/lib/ubid-ledger/allocation.ts:94 calls toMinor() on
--      upstream's UN-ROUNDED `subtotal` and `tax_total`, and
--      apps/api/src/lib/ubid-ledger/money.ts throws MoneyPrecisionError on any
--      value carrying more precision than a centavo. calculateTaxTotal is a
--      plain `amount * rate / 100` with no rounding, so at any rate whose basis
--      points are not a divisor-friendly figure MOST line prices produce a
--      fractional centavo: ₱99.99 at 12% EXCLUSIVE yields tax_total 11.9988 and
--      allocation throws. INCLUSIVE is worse — subtotal becomes net and throws
--      as well.
--
-- That throw is the correct failure and it is loud, but it stops payouts for
-- every affected order. `bun run ops/tax/preflight.ts --rate-bps <n> --mode
-- <MODE>` counts how many live prices would do it, at the rate under
-- consideration, BEFORE this file is run. Neither the ledger nor the commission
-- module is modified by this lane; the exposure is reported, not papered over.
--
-- To stand down: the reverse transaction, both halves together —
--
--   BEGIN;
--     UPDATE ubid_tax_policy SET state = 'SUSPENDED', medusa_tax_rate_id = NULL
--      WHERE jurisdiction = 'PH' AND scope = 'STANDARD';
--     DELETE FROM tax_rate WHERE id = '<ubid_tax_rate_id>';
--   COMMIT;
--
-- SUSPENDED is a refusal, not a release: assertRuled() rejects it, so PH carts
-- fail again with TAX_POLICY_UNRULED. Genuinely releasing the jurisdiction
-- means deleting its ubid_tax_policy rows, which is a deliberate act with a
-- name.
-- ─────────────────────────────────────────────────────────────────────────
