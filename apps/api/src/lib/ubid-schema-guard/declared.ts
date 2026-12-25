/**
 * The hand-maintained half, kept as small as it can be and stated plainly.
 *
 * Everything the parser can read out of a migration is read out of it. What is
 * listed here is only what parsing CANNOT reach, and each entry says why.
 *
 * ── DECLARED_REQUIREMENTS ────────────────────────────────────────────────
 * DDL that executes inside a DO block. The parser treats a DO block as opaque
 * — reading plpgsql control flow to decide which branch runs would be a second
 * SQL engine, and a wrong answer there is worse than no answer. An entry here
 * is a human saying "this block does reach the database unconditionally".
 *
 * ── ACKNOWLEDGED_STATEMENTS ──────────────────────────────────────────────
 * Every DO block and every statement shape the parser does not recognise must
 * appear here, keyed by a digest of its own text. If a migration adds a DO
 * block, or an acknowledged one is edited, the digest no longer matches and the
 * guard exits non-zero asking for it to be accounted for. That is the whole
 * anti-rot mechanism: coverage can be declined, but not silently lost.
 *
 * Statements that are data rather than schema (INSERT/UPDATE/DELETE/WITH), and
 * transaction or psql meta-commands, are reported but need no entry — they
 * declare no object, so there is nothing for a guard to check.
 */

import type { Requirement } from "./types"

export const DECLARED_REQUIREMENTS: readonly Requirement[] = [
  {
    kind: "constraint",
    relation: "ubid_import_source",
    name: "chk_ubid_source_sync_state",
    migration: "2026-09-03-ubid-shopify-connector.sql",
    origin: "DECLARED",
    why: "ALTER TABLE ... ADD CONSTRAINT wrapped in DO $$ ... EXCEPTION WHEN duplicate_object $$ for re-runnability. It always executes.",
  },
  {
    kind: "constraint",
    relation: "ubid_tax_policy",
    name: "ubid_tp_active_ids_are_substantive_ck",
    migration: "2026-12-25-ubid-tax-governance.sql",
    origin: "DECLARED",
    why: "Added inside DO $$ IF NOT EXISTS (SELECT FROM pg_constraint) $$, which is an idempotency guard rather than a condition — the constraint is always the end state.",
  },
]

export type Acknowledgement = {
  migration: string
  digest: string
  why: string
}

/**
 * Digests are of the collapsed statement text. Editing an acknowledged block
 * changes its digest and the guard asks for it again, by design.
 */
export const ACKNOWLEDGED_STATEMENTS: readonly Acknowledgement[] = [
  // The engagement migrations assert their own prerequisites in a DO block
  // before creating anything, so a migration applied out of order fails loudly
  // instead of half-building a feature. They declare no object, so there is
  // nothing for the guard to check — but they are acknowledged by digest so
  // that EDITING one is noticed rather than silently losing coverage.
  {
    migration: "2026-12-25-ubid-alert-dispatch.sql",
    digest: "1c1196217dad25c8",
    why:
      "Dependency assertion: refuses unless BOTH ubid_engagement_flag and " +
      "ubid_alert_preference exist. Creates nothing. The second check is the " +
      "load-bearing one — a dispatcher that cannot read an opt-out must not be " +
      "installed at all.",
  },
  {
    migration: "2026-12-25-ubid-alerts.sql",
    digest: "d37bdd73294ed716",
    why: "Dependency assertion: refuses unless ubid_engagement_flag exists. Creates nothing.",
  },
  {
    migration: "2026-12-25-ubid-deal-calendar.sql",
    digest: "7f8c57b99303ae49",
    why: "Dependency assertion: refuses unless ubid_engagement_flag exists. Creates nothing.",
  },
  {
    migration: "2026-12-25-ubid-referral.sql",
    digest: "6ef89d97246160d9",
    why: "Dependency assertion: refuses unless ubid_engagement_flag and ubid_engagement_ledger_entry exist. Creates nothing.",
  },
  {
    migration: "2026-12-25-ubid-trending.sql",
    digest: "eee4aa3c5fa6a49c",
    why: "Dependency assertion: refuses unless ubid_engagement_flag and ubid_engagement_event exist. Creates nothing.",
  },
  {
    migration: "2026-09-03-ubid-shopify-connector.sql",
    digest: "6dcda09f676ec6d1",
    why: "Adds chk_ubid_source_sync_state; listed in DECLARED_REQUIREMENTS above.",
  },
  {
    migration: "2026-12-25-ubid-ph-vat.sql",
    digest: "912283a357423019",
    why: "Inserts the `ph` row into upstream tax_region and points the policy rows at it. Row content, not schema — see limit 1 below.",
  },
  {
    migration: "2026-12-25-ubid-product-authorship-backfill.sql",
    digest: "0b939db8403c52bd",
    why: "A RAISE EXCEPTION guard against a member belonging to two sellers. Creates nothing.",
  },
  {
    migration: "2026-12-25-ubid-variant-shipping-seller-scope.sql",
    digest: "30007689ec6577a1",
    why: "A RAISE EXCEPTION guard refusing to backfill an owner for an unowned measurement. Creates nothing.",
  },
  {
    migration: "2026-12-25-ubid-tax-governance.sql",
    digest: "b97b1a99eafb56c3",
    why: "Creates two CONSTRAINT TRIGGERs on upstream tax_rate/tax_region and ubid_tp_region_fk, and SKIPS all three when the Medusa schema is absent. Genuinely conditional: their absence is not evidence the migration did not run, so the guard must not require them.",
  },
  {
    migration: "2026-12-25-ubid-migration-ledger.sql",
    digest: "50fd90129fb4bca9",
    why: "The one-time backfill. Writes only ubid_migration rows, inferred from objects already present; creates no schema object.",
  },
  {
    migration: "2026-12-25-ubid-migration-ledger.sql",
    digest: "54da1d73f1b54cd7",
    why: "Records the 2026-12-25-ubid-ph-vat.sql withholding, and only when its objects are genuinely absent. Writes one ubid_migration row.",
  },
  {
    migration: "2026-12-25-ubid-tax-governance.sql",
    digest: "913a4a5ad9ec3fe9",
    why: "Adds ubid_tp_active_ids_are_substantive_ck; listed in DECLARED_REQUIREMENTS above.",
  },
]

export const acknowledgementFor = (
  migration: string,
  digest: string
): Acknowledgement | null =>
  ACKNOWLEDGED_STATEMENTS.find((a) => a.migration === migration && a.digest === digest) ?? null

/**
 * What this guard cannot tell you, recorded so nobody mistakes a pass for more
 * than it is:
 *
 *  1. Row content. A migration that seeds ubid_tax_policy with three UNRULED
 *     rows is "applied" to this guard the moment the table exists. Data-only
 *     migrations (2026-09-02-php-offer-price-rules.sql) declare no object at
 *     all and are reported as NO_CHECKABLE_OBJECTS — the ledger is the only
 *     record that they ran.
 *  2. Definition drift under an unchanged name. A CHECK constraint, a view or
 *     a function body can be replaced without the name changing; presence is
 *     all that is compared. CREATE OR REPLACE VIEW ubid_seller_balance appears
 *     in two migrations, so the view is attributed to the later one.
 *  3. Which columns the application genuinely reads. The requirement set is
 *     every object the migrations declare, a superset of what any one code path
 *     needs. That errs towards failing loudly, which is the side to err on.
 *  4. Whether a withheld migration SHOULD be withheld. The ledger records the
 *     decision; it does not justify it.
 */
export const COVERAGE_LIMITS = [
  "row content and data-only migrations",
  "definition drift under an unchanged object name",
  "which of the declared objects the application actually reads",
  "whether a withheld migration ought to stay withheld",
] as const
