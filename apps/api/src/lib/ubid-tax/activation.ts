/**
 * Turning three withheld migrations and one ruling into a single transaction.
 *
 * ── The problem ───────────────────────────────────────────────────────────
 *
 * 2026-12-25-ubid-ph-vat.sql, -tax-governance.sql and -tax-governance-2.sql are
 * written, tested and deliberately UNAPPLIED (recorded WITHHELD in
 * ubid_migration). They are withheld because applying them is not inert: the
 * policy ROW is what opts a jurisdiction into governance, a live PH sales region
 * exists, and createCartWorkflow runs the governed tax workflow on cart
 * CREATION. The instant `ubid_tax_policy` exists with PH STANDARD UNRULED,
 * every PH cart is refused — legibly, as a 400 with a reason code, and still
 * totally.
 *
 * So the DDL and the ruling must COMMIT TOGETHER. The governance migrations
 * already force half of that: their constraint triggers are DEFERRABLE
 * INITIALLY DEFERRED precisely so the ACTIVE policy row and the upstream
 * tax_rate row can appear in either order inside one transaction and be checked
 * together at COMMIT. This module extends the same property to the DDL, so that
 * "apply and activate atomically" is the supported path rather than a thing an
 * operator has to work out from a comment.
 *
 * ── Why a builder and not just a .sql file ────────────────────────────────
 *
 * Each of the three migrations opens `BEGIN;` and ends `COMMIT;`. psql runs an
 * included file in the caller's session, so an inner COMMIT ends the OUTER
 * transaction — committing `ubid_tax_policy` with PH UNRULED and opening
 * exactly the window we are closing. Those three files are not edited by this
 * lane, so their outer transaction is stripped here instead, by
 * `stripOuterTransaction`, which refuses anything it does not recognise rather
 * than guessing.
 *
 * ── What this module does NOT do ──────────────────────────────────────────
 *
 * It does not decide anything. Every value in the emitted SQL comes from a
 * `RulingInput` that ./ruling.ts has already validated, and ./ruling.ts has no
 * defaults at all. There is no rate in this file, no pricing mode, no TIN. The
 * SQL text itself is read from ops/migrations/2026-12-25-ubid-tax-activation.sql
 * rather than assembled here, so the psql path and the programmatic path run
 * the same statements and a reviewer has one file to read.
 */

import fs from "fs"
import path from "path"

import { TaxRefusal } from "./errors"
import type { RulingInput } from "./ruling"
import type { SqlRunner } from "./types"

export const PH_VAT_MIGRATION = "2026-12-25-ubid-ph-vat.sql"
export const GOVERNANCE_MIGRATION = "2026-12-25-ubid-tax-governance.sql"
export const GOVERNANCE_2_MIGRATION = "2026-12-25-ubid-tax-governance-2.sql"
export const ACTIVATION_MIGRATION = "2026-12-25-ubid-tax-activation.sql"

/**
 * The three files, in apply order. Order is not alphabetical by accident:
 * part two replaces functions part one creates, and the activation body relies
 * on the constraint triggers both of them attach, so that its own writes are
 * validated by the governance rules at COMMIT rather than escaping them.
 */
export const WITHHELD_MIGRATIONS: readonly string[] = [
  PH_VAT_MIGRATION,
  GOVERNANCE_MIGRATION,
  GOVERNANCE_2_MIGRATION,
]

const BODY_BEGIN = "-- >>> UBID ACTIVATION BODY BEGIN"
const BODY_END = "-- <<< UBID ACTIVATION BODY END"

export class ActivationPlanRefused extends TaxRefusal {
  constructor(reason: string) {
    super(
      "ActivationPlanRefused",
      "TAX_ACTIVATION_PLAN_REFUSED",
      `refusing to build an activation transaction — ${reason}`
    )
  }
}


/**
 * Find ops/migrations from wherever this is running.
 *
 * The API runs from source in dev and from .medusa/server/ after a build, so a
 * relative path from __dirname is right in one and wrong in the other. Walking
 * up until the activation migration is actually found is the only resolution
 * that is correct in both, and returning null rather than a guessed path means
 * a caller reports "the runbook could not be located" instead of "the file does
 * not exist" about a path nobody chose.
 */
export const resolveMigrationsDir = (startFrom: string[]): string | null => {
  for (const start of startFrom) {
    let dir = path.resolve(start)
    for (let depth = 0; depth < 12; depth += 1) {
      const candidate = path.join(dir, "ops", "migrations")
      if (fs.existsSync(path.join(candidate, ACTIVATION_MIGRATION))) return candidate
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return null
}

export class ActivationRunbookMissing extends TaxRefusal {
  constructor() {
    super(
      "ActivationRunbookMissing",
      "TAX_ACTIVATION_RUNBOOK_MISSING",
      `ops/migrations/${ACTIVATION_MIGRATION} could not be located from this process. ` +
        `The ruling SQL is read from that file rather than rebuilt in TypeScript so the psql ` +
        `path and this one cannot drift; without it there is nothing to run, and a ruling ` +
        `assembled on the spot is exactly the duplication that drift comes from.`
    )
  }
}

/** A SQL string literal. Validated input only; apostrophes are doubled. */
export const quoteLiteral = (value: string): string => `'${value.replace(/'/g, "''")}'`

/**
 * Strip the outer `BEGIN;` / `COMMIT;` from a migration, or refuse.
 *
 * Refusing is the point. A file with no BEGIN, with two, or with a COMMIT that
 * is not its last statement is a file whose transaction boundaries this builder
 * does not understand, and splicing it anyway is how a half-applied schema gets
 * committed. The check is textual and deliberately strict: it matches a BEGIN or
 * COMMIT that stands alone on its own line at column zero, which is how all
 * three migrations are written and how a reviewer reads them.
 */
export const stripOuterTransaction = (sql: string, label: string): string => {
  const begins = sql.match(/^BEGIN\s*;\s*$/gim) ?? []
  const commits = sql.match(/^COMMIT\s*;\s*$/gim) ?? []

  if (begins.length !== 1 || commits.length !== 1) {
    throw new ActivationPlanRefused(
      `${label} has ${begins.length} top-level BEGIN and ${commits.length} top-level COMMIT; ` +
        `exactly one of each is required. Its transaction boundaries are not what this builder ` +
        `assumes, and splicing it blind could commit the schema half without the ruling half — ` +
        `which takes every cart in a governed jurisdiction out of service.`
    )
  }

  const beginAt = sql.search(/^BEGIN\s*;\s*$/im)
  const commitAt = sql.search(/^COMMIT\s*;\s*$/im)
  if (beginAt > commitAt) {
    throw new ActivationPlanRefused(
      `${label} has its COMMIT before its BEGIN, which this builder will not reorder.`
    )
  }

  const head = sql.slice(0, beginAt)
  const body = sql.slice(beginAt).replace(/^BEGIN\s*;\s*$/im, "")
  const withoutCommit = body.replace(/^COMMIT\s*;\s*$/im, "")

  // The header comments are kept. They are the reason each migration exists and
  // an operator reading `plan` output is the person who most needs them.
  return `${head}${withoutCommit}`
}

/** The ruling half, verbatim, from the activation migration's markers. */
export const activationBody = (activationSql: string): string => {
  const start = activationSql.indexOf(BODY_BEGIN)
  const end = activationSql.indexOf(BODY_END)
  if (start < 0 || end < 0 || end < start) {
    throw new ActivationPlanRefused(
      `${ACTIVATION_MIGRATION} does not carry the body markers ` +
        `"${BODY_BEGIN}" / "${BODY_END}". The ruling SQL is read from that file rather than ` +
        `rebuilt here so that psql and this builder cannot drift apart; without the markers ` +
        `there is nothing to read.`
    )
  }
  return activationSql.slice(start + BODY_BEGIN.length, end)
}

/** psql variable name → the value for it, derived only from a validated ruling. */
export const parameterBindings = (ruling: RulingInput): Record<string, string> => ({
  ubid_jurisdiction: ruling.jurisdiction,
  ubid_scope: ruling.scope,
  ubid_rate_bps: String(ruling.rate_bps),
  ubid_pricing_mode: ruling.pricing_mode,
  ubid_statutory_taxpayer: ruling.statutory_taxpayer,
  ubid_registration_state: ruling.registration_state,
  ubid_tin: ruling.tin,
  ubid_ruling_ref: ruling.ruling_ref,
  ubid_ruled_by: ruling.ruled_by,
  ubid_tax_rate_id: ruling.tax_rate_id,
  ubid_tax_rate_code: ruling.tax_rate_code,
  ubid_tax_rate_name: ruling.tax_rate_name,
})

/**
 * Replace every `:'name'` psql reference with a quoted literal.
 *
 * A reference this does not recognise is a refusal rather than a pass-through:
 * an unknown parameter means someone added one to the SQL without adding it to
 * the ruling, and leaving `:'x'` in text handed to `pg` produces a syntax error
 * halfway through a transaction instead of a sentence before it starts.
 *
 * The placeholder sentinel can never survive this step — ./ruling.ts refuses it
 * before a `RulingInput` exists — so the SQL's own placeholder refusals are
 * unreachable on this path and reachable on the psql path. Both are kept.
 */
export const substituteParameters = (
  sql: string,
  ruling: RulingInput
): string => {
  const bindings = parameterBindings(ruling)
  const unknown = new Set<string>()

  const out = sql.replace(/:'([A-Za-z_][A-Za-z0-9_]*)'/g, (_match, name: string) => {
    const value = bindings[name]
    if (value === undefined) {
      unknown.add(name)
      return _match
    }
    return quoteLiteral(value)
  })

  if (unknown.size > 0) {
    throw new ActivationPlanRefused(
      `${ACTIVATION_MIGRATION} references parameter(s) this builder cannot supply: ` +
        `${[...unknown].join(", ")}. Add them to RulingInput and parameterBindings, or the ` +
        `emitted SQL would carry an unsubstituted psql reference into a live transaction.`
    )
  }

  return out
}

export interface ActivationPlanInput {
  migrationsDir: string
  ruling: RulingInput
  /** Skip the DDL and emit only the ruling half (re-activation, extra scope). */
  rulingOnly?: boolean
  /** Who is running this, recorded in the emitted header. */
  by?: string
}

export interface ActivationPlan {
  /** The combined transaction, parameters substituted, no psql meta-commands. */
  sql: string
  /** The same text with `\set ON_ERROR_STOP on` prepended, for `psql -f`. */
  psql: string
  /** The migrations spliced in, in order. Empty when rulingOnly. */
  migrations: readonly string[]
  ruling: RulingInput
}

const header = (input: ActivationPlanInput, migrations: readonly string[]): string => `
-- ═══════════════════════════════════════════════════════════════════════
-- uBid tax activation — GENERATED, ONE TRANSACTION, DO NOT EDIT BY HAND.
--
--   built by      ops/tax/activate.ts plan
--   built at      ${new Date().toISOString()}
--   requested by  ${input.by ?? "(not recorded)"}
--   jurisdiction  ${input.ruling.jurisdiction}/${input.ruling.scope}
--   rate          ${input.ruling.rate_bps} bps, ${input.ruling.pricing_mode}
--   ruling ref    ${input.ruling.ruling_ref}
--   ruled by      ${input.ruling.ruled_by}
--
-- Everything below runs inside ONE transaction: the schema the three withheld
-- migrations create, the ruling that makes the jurisdiction chargeable, the
-- upstream tax_rate row behind it, and the ledger entries that record the
-- applies. There is no committed instant in which the jurisdiction is governed
-- and unruled, which is the state that refuses every cart in it.
--
-- If anything objects — a CHECK, one of the deferred constraint triggers at
-- COMMIT, or one of the activation body's own refusals — the whole thing rolls
-- back and the database is exactly as it was.
--
-- Spliced migrations, in apply order:
${migrations.map((m) => `--   ${m}`).join("\n") || "--   (none — ruling half only)"}
--
-- The migration files' own BEGIN/COMMIT have been stripped; their headers are
-- kept, because they say why each rule exists.
-- ═══════════════════════════════════════════════════════════════════════
`

/**
 * Build the whole thing. Pure: reads files, writes nothing, touches no
 * database. `plan` prints the result so an operator can read the exact text
 * before `apply` runs it.
 */
export const buildActivationPlan = (input: ActivationPlanInput): ActivationPlan => {
  const read = (file: string): string => {
    const full = path.join(input.migrationsDir, file)
    if (!fs.existsSync(full)) {
      throw new ActivationPlanRefused(`${full} does not exist`)
    }
    return fs.readFileSync(full, "utf8")
  }

  const migrations = input.rulingOnly ? [] : WITHHELD_MIGRATIONS
  const schemaHalf = migrations
    .map((file) => `\n-- ──── ${file} ────\n${stripOuterTransaction(read(file), file)}`)
    .join("\n")

  const rulingHalf = substituteParameters(
    stripOuterTransaction(activationBody(read(ACTIVATION_MIGRATION)), ACTIVATION_MIGRATION),
    input.ruling
  )

  const sql = [
    header(input, migrations),
    "BEGIN;",
    "",
    "-- Stated rather than relied on: the governance triggers are already",
    "-- DEFERRABLE INITIALLY DEFERRED, and the whole safety property of this",
    "-- transaction is that they fire at COMMIT, with both halves present.",
    "SET CONSTRAINTS ALL DEFERRED;",
    schemaHalf,
    rulingHalf,
    "COMMIT;",
    "",
  ].join("\n")

  return {
    sql,
    psql: `\\set ON_ERROR_STOP on\n${sql}`,
    migrations,
    ruling: input.ruling,
  }
}

/**
 * The ruling half alone, as statements to run INSIDE a transaction the caller
 * already opened — what the admin route uses.
 *
 * The route is deliberately the ruling half only. Applying DDL over HTTP, from
 * a request handler, against a live database is not a thing this lane offers:
 * the schema half is a reviewed migration and goes through ops/tax/activate.ts,
 * where the operator sees the full text first. What the route removes is the
 * need for psql to record a RULING, which is the part an owner actually does.
 */
export const rulingStatements = (
  migrationsDir: string,
  ruling: RulingInput
): string => {
  const file = path.join(migrationsDir, ACTIVATION_MIGRATION)
  if (!fs.existsSync(file)) {
    throw new ActivationPlanRefused(`${file} does not exist`)
  }
  return substituteParameters(
    stripOuterTransaction(
      activationBody(fs.readFileSync(file, "utf8")),
      ACTIVATION_MIGRATION
    ),
    ruling
  )
}

/**
 * A SQL runner that can open a transaction. `knex` satisfies this; so does a
 * `pg.Client` wrapper. Named separately from SqlRunner because the governance
 * triggers make "all of it or none of it" a correctness property rather than a
 * convenience, and a caller holding only a SqlRunner must not be able to ask
 * for an activation.
 */
export interface TransactionalSqlRunner extends SqlRunner {
  transaction<T>(callback: (trx: SqlRunner) => Promise<T>): Promise<T>
}

export class PolicyRecordAbsent extends TaxRefusal {
  constructor() {
    super(
      "PolicyRecordAbsent",
      "TAX_POLICY_RECORD_ABSENT",
      `ubid_tax_policy does not exist on this database, so there is no jurisdiction under ` +
        `uBid tax governance and nothing to activate. The three schema migrations are ` +
        `WITHHELD on purpose; apply them together with a ruling via ` +
        `\`bun run ops/tax/activate.ts apply\`, which does both in one transaction. Applying ` +
        `them first and ruling afterwards refuses every cart in the jurisdiction in between.`
    )
  }
}

/**
 * Whether this database carries the ruling record at all.
 *
 * `to_regclass` first, always, and before any statement references the table.
 * ops/ migrations are applied to scratch databases, the three tax migrations
 * are withheld from this one, and a missing table is a fact to read rather than
 * an exception to swallow. Every guard in this library opens this way.
 */
export const policyRecordExists = async (knex: SqlRunner): Promise<boolean> => {
  const { rows } = await knex.raw(
    `SELECT to_regclass('public.ubid_tax_policy') IS NOT NULL AS present`
  )
  return rows[0]?.present === true
}

export interface ActivationResult {
  jurisdiction: string
  scope: string
  state: string
  rate_bps: number
  pricing_mode: string
  medusa_tax_rate_id: string | null
  medusa_tax_region_id: string | null
  ruled_at: string | null
}

/**
 * Record a ruling and activate it, in one transaction.
 *
 * Every refusal inside the SQL aborts the transaction, and so does every
 * deferred governance trigger at COMMIT; the caller sees one error and the
 * database sees no change. The upstream tax_rate row and the ACTIVE policy row
 * are written by that SQL in the order the migrations' header documents, which
 * is to say in no particular order — the triggers do not care, which is the
 * whole purpose of their being deferrable.
 */
export const recordAndActivateRuling = async (
  knex: TransactionalSqlRunner,
  migrationsDir: string,
  ruling: RulingInput
): Promise<ActivationResult> => {
  if (!(await policyRecordExists(knex))) {
    throw new PolicyRecordAbsent()
  }

  const statements = rulingStatements(migrationsDir, ruling)

  return knex.transaction(async (trx) => {
    await trx.raw("SET CONSTRAINTS ALL DEFERRED")
    await trx.raw(statements)

    const { rows } = await trx.raw(
      `SELECT jurisdiction, scope, state, rate_bps, pricing_mode,
              medusa_tax_rate_id, medusa_tax_region_id, ruled_at
         FROM ubid_tax_policy
        WHERE jurisdiction = :j AND scope = :s`,
      { j: ruling.jurisdiction, s: ruling.scope }
    )
    const row = rows[0]
    if (!row) {
      // Unreachable through the SQL above, which refuses a missing row by name.
      // Kept because "activated something that is not there" must never be a
      // silent success.
      throw new ActivationPlanRefused(
        `${ruling.jurisdiction}/${ruling.scope} could not be read back after activation`
      )
    }

    return {
      jurisdiction: String(row.jurisdiction),
      scope: String(row.scope),
      state: String(row.state),
      rate_bps: Number(row.rate_bps),
      pricing_mode: String(row.pricing_mode),
      medusa_tax_rate_id:
        typeof row.medusa_tax_rate_id === "string" ? row.medusa_tax_rate_id : null,
      medusa_tax_region_id:
        typeof row.medusa_tax_region_id === "string" ? row.medusa_tax_region_id : null,
      ruled_at:
        row.ruled_at instanceof Date
          ? row.ruled_at.toISOString()
          : typeof row.ruled_at === "string"
            ? row.ruled_at
            : null,
    }
  })
}
