/**
 * The vocabulary of "what a migration declares" and "what the database has".
 *
 * uBid's migrations are hand-run SQL under ops/migrations/. They are not part
 * of Medusa's migration run, so nothing in the application reconciles them and
 * nothing fails when one is skipped. Two incidents on 2026-12-25 came from
 * exactly that: committed code queried ubid_variant_shipping.seller_id and
 * ubid_wanted_post, neither of which existed, because the migration declaring
 * them had never been applied. Unit specs did not catch either one — they build
 * a scratch database and apply the migrations themselves, so they prove the
 * code works against the schema it expects, never against the schema that is.
 */

export type ObjectKind =
  | "table"
  | "view"
  | "column"
  | "not_null"
  | "constraint"
  | "index"
  | "trigger"
  | "function"

export type RequirementOrigin = "PARSED" | "DECLARED"

export type Requirement = {
  kind: ObjectKind
  /** Owning table or view. Empty for schema-scoped objects (index, function). */
  relation: string
  /** Column, constraint, index, trigger or function name. Empty for a relation. */
  name: string
  migration: string
  origin: RequirementOrigin
  why?: string
}

/**
 * A statement the parser deliberately produced no requirement from. Every one
 * is reported. The two risky categories must be accounted for by name in
 * declared.ts, so coverage cannot shrink without someone saying so.
 */
export type UncoveredCategory =
  | "CONDITIONAL_BLOCK"
  | "DATA"
  | "TRANSACTION"
  | "PSQL_META"
  | "UNRECOGNISED"

export type UncoveredStatement = {
  migration: string
  line: number
  category: UncoveredCategory
  /** sha256 prefix of the statement text; an edit invalidates its acknowledgement. */
  digest: string
  excerpt: string
  accountedFor: string | null
}

export type MigrationExpectation = {
  migration: string
  checksum: string
  requirements: Requirement[]
  uncovered: UncoveredStatement[]
  /** Table constraints written without CONSTRAINT <name>; Postgres names them. */
  unnamedConstraints: number
}

export type SchemaSnapshot = {
  /** False until every catalogue query has returned. A report built on an
   *  unprobed snapshot can never pass: absence of evidence is not evidence. */
  probed: boolean
  schema: string
  tables: Set<string>
  views: Set<string>
  columns: Map<string, Set<string>>
  notNull: Map<string, Set<string>>
  constraints: Set<string>
  indexes: Set<string>
  triggers: Set<string>
  functions: Set<string>
}

export type LedgerState = "APPLIED" | "WITHHELD"

export type LedgerRow = {
  filename: string
  state: LedgerState
  checksum: string | null
  appliedAt: Date | null
  evidence: string
  note: string | null
}

export type Ledger = { present: boolean; rows: LedgerRow[] }

export type MigrationStatus =
  | "APPLIED"
  | "PARTIAL"
  | "MISSING"
  | "WITHHELD"
  | "NO_CHECKABLE_OBJECTS"

export type MigrationFinding = {
  migration: string
  status: MigrationStatus
  required: number
  absent: Requirement[]
  ledger: LedgerRow | null
  /** The ledger says APPLIED and the objects are not there. */
  ledgerDisagrees: boolean
  /** The file has changed since the checksum in the ledger was recorded. */
  checksumChanged: boolean
  uncovered: UncoveredStatement[]
  unaccounted: UncoveredStatement[]
}

export type GuardOutcome =
  | "PASS"
  | "SCHEMA_BEHIND"
  | "COVERAGE_UNACCOUNTED"
  | "NOT_CHECKED"

export const EXIT: Record<GuardOutcome, number> = {
  PASS: 0,
  SCHEMA_BEHIND: 1,
  COVERAGE_UNACCOUNTED: 2,
  NOT_CHECKED: 3,
}

export type GuardReport = {
  outcome: GuardOutcome
  exitCode: number
  checkedRequirements: number
  totalRequirements: number
  findings: MigrationFinding[]
  ledgerPresent: boolean
  /** Ledger rows naming a file that is not in ops/migrations/. */
  orphanLedgerRows: LedgerRow[]
  notCheckedReason: string | null
  strict: boolean
}
