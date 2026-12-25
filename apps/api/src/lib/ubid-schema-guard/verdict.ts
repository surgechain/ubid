/**
 * Comparing the expectation against the snapshot, and deciding the exit code.
 *
 * Four outcomes, and the order of precedence between them is the point:
 *
 *   NOT_CHECKED (3)          the probe did not complete, so nothing is known
 *   SCHEMA_BEHIND (1)        an object committed code declares is absent
 *   COVERAGE_UNACCOUNTED (2) a statement nobody has accounted for
 *   PASS (0)                 every declared object is present
 *
 * NOT_CHECKED outranks everything. A guard whose probe failed must not report
 * a clean database, and must not report a dirty one either — it has to say that
 * it did not look.
 */

import { acknowledgementFor } from "./declared"
import { LEDGER_MIGRATION } from "./ledger"
import type {
  GuardOutcome,
  GuardReport,
  Ledger,
  LedgerRow,
  MigrationExpectation,
  MigrationFinding,
  MigrationStatus,
  Requirement,
  SchemaSnapshot,
  UncoveredStatement,
} from "./types"
import { EXIT } from "./types"

export function isPresent(requirement: Requirement, snapshot: SchemaSnapshot): boolean {
  switch (requirement.kind) {
    case "table":
      return snapshot.tables.has(requirement.relation)
    case "view":
      return snapshot.views.has(requirement.relation)
    case "column":
      return snapshot.columns.get(requirement.relation)?.has(requirement.name) ?? false
    case "not_null":
      return snapshot.notNull.get(requirement.relation)?.has(requirement.name) ?? false
    case "constraint":
      return snapshot.constraints.has(`${requirement.relation}.${requirement.name}`)
    case "index":
      return snapshot.indexes.has(requirement.name)
    case "trigger":
      return snapshot.triggers.has(`${requirement.relation}.${requirement.name}`)
    case "function":
      return snapshot.functions.has(requirement.name)
    default:
      return false
  }
}

export const describe = (requirement: Requirement): string => {
  switch (requirement.kind) {
    case "table":
      return `table ${requirement.relation}`
    case "view":
      return `view ${requirement.relation}`
    case "column":
      return `column ${requirement.relation}.${requirement.name}`
    case "not_null":
      return `NOT NULL on ${requirement.relation}.${requirement.name}`
    case "constraint":
      return `constraint ${requirement.relation}.${requirement.name}`
    case "index":
      return `index ${requirement.name}`
    case "trigger":
      return `trigger ${requirement.name} on ${requirement.relation}`
    case "function":
      return `function ${requirement.name}()`
    default:
      return `${requirement.kind} ${requirement.name}`
  }
}

const statusOf = (
  required: number,
  absentCount: number,
  ledgerRow: LedgerRow | null
): MigrationStatus => {
  if (required === 0) return "NO_CHECKABLE_OBJECTS"
  if (absentCount === 0) return "APPLIED"
  if (ledgerRow?.state === "WITHHELD") return "WITHHELD"
  return absentCount === required ? "MISSING" : "PARTIAL"
}

const accountFor = (statements: UncoveredStatement[]): UncoveredStatement[] =>
  statements.map((s) =>
    s.category === "CONDITIONAL_BLOCK" || s.category === "UNRECOGNISED"
      ? { ...s, accountedFor: acknowledgementFor(s.migration, s.digest)?.why ?? null }
      : { ...s, accountedFor: `${s.category.toLowerCase()} — declares no schema object` }
  )

export type EvaluateInput = {
  expectations: MigrationExpectation[]
  snapshot: SchemaSnapshot
  ledger: Ledger
  strict: boolean
  allowUnaccounted: boolean
  probeError?: string | null
}

export function evaluate(input: EvaluateInput): GuardReport {
  const { expectations, snapshot, ledger, strict, allowUnaccounted } = input
  const byFile = new Map(ledger.rows.map((r) => [r.filename, r]))

  const findings: MigrationFinding[] = []
  let checked = 0
  let total = 0

  for (const expectation of expectations) {
    const ledgerRow = byFile.get(expectation.migration) ?? null
    const absent: Requirement[] = []

    for (const requirement of expectation.requirements) {
      total += 1
      if (!snapshot.probed) continue
      checked += 1
      if (!isPresent(requirement, snapshot)) absent.push(requirement)
    }

    const uncovered = accountFor(expectation.uncovered)
    findings.push({
      migration: expectation.migration,
      status: statusOf(expectation.requirements.length, absent.length, ledgerRow),
      required: expectation.requirements.length,
      absent,
      ledger: ledgerRow,
      ledgerDisagrees: ledgerRow?.state === "APPLIED" && absent.length > 0,
      checksumChanged:
        ledgerRow?.checksum !== null &&
        ledgerRow?.checksum !== undefined &&
        ledgerRow.checksum !== expectation.checksum,
      uncovered,
      unaccounted: uncovered.filter((s) => s.accountedFor === null),
    })
  }

  const known = new Set(expectations.map((e) => e.migration))
  const orphanLedgerRows = ledger.rows.filter((r) => !known.has(r.filename))

  const behind = findings.some(
    (f) =>
      f.status === "MISSING" ||
      f.status === "PARTIAL" ||
      f.checksumChanged ||
      (strict && f.status === "WITHHELD")
  )
  const unaccounted = findings.some((f) => f.unaccounted.length > 0)

  // The ledger table is declared by a migration like any other, so a database
  // without it is already SCHEMA_BEHIND through the ordinary path. This only
  // supplies the explanation when that migration is not in the directory.
  const ledgerMissingWithoutFile =
    !ledger.present && !known.has(LEDGER_MIGRATION)

  let outcome: GuardOutcome = "PASS"
  let notCheckedReason: string | null = null

  if (!snapshot.probed) {
    outcome = "NOT_CHECKED"
    notCheckedReason =
      input.probeError ?? "the schema probe did not complete; no comparison was made"
  } else if (checked !== total) {
    outcome = "NOT_CHECKED"
    notCheckedReason = `only ${checked} of ${total} declared objects were compared`
  } else if (behind) {
    outcome = "SCHEMA_BEHIND"
  } else if (unaccounted && !allowUnaccounted) {
    outcome = "COVERAGE_UNACCOUNTED"
  }

  if (outcome === "PASS" && ledgerMissingWithoutFile) {
    outcome = "SCHEMA_BEHIND"
  }

  return {
    outcome,
    exitCode: EXIT[outcome],
    checkedRequirements: checked,
    totalRequirements: total,
    findings,
    ledgerPresent: ledger.present,
    orphanLedgerRows,
    notCheckedReason,
    strict,
  }
}
