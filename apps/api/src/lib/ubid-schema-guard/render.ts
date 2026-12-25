/**
 * The report a supervisor reads. The only thing that has to be unmissable is
 * which file to apply, so every absent object is printed under the exact path
 * of the migration that declares it.
 */

import { COVERAGE_LIMITS } from "./declared"
import { describe } from "./verdict"
import type { GuardReport, MigrationFinding } from "./types"

const RULE = "─".repeat(72)
const LIST_CAP = 8

const label: Record<MigrationFinding["status"], string> = {
  APPLIED: "applied",
  PARTIAL: "PARTIALLY APPLIED",
  MISSING: "NOT APPLIED",
  WITHHELD: "withheld",
  NO_CHECKABLE_OBJECTS: "no checkable objects",
}

export function render(report: GuardReport, migrationsDir: string): string {
  const out: string[] = []
  const say = (line = "") => out.push(line)

  say("uBid schema guard")
  say(RULE)

  if (report.outcome === "NOT_CHECKED") {
    say("DID NOT CHECK — the result of this run tells you nothing about the database.")
    say(`  reason: ${report.notCheckedReason ?? "unknown"}`)
    say("")
    say("Treat this exactly as you would a failure: no object was confirmed present.")
    return out.join("\n")
  }

  say(
    `Compared ${report.checkedRequirements} declared object(s) across ` +
      `${report.findings.length} migration file(s).`
  )
  say(
    report.ledgerPresent
      ? "Ledger ubid_migration: present."
      : "Ledger ubid_migration: ABSENT — applied state can only be inferred from the schema."
  )
  say("")

  const broken = report.findings.filter(
    (f) => f.status === "MISSING" || f.status === "PARTIAL" || f.checksumChanged
  )
  if (broken.length > 0) {
    say("SCHEMA BEHIND — committed code depends on objects this database does not have:")
    say("")
    for (const finding of broken) {
      say(`  ${migrationsDir}/${finding.migration}`)
      say(`    status: ${label[finding.status]} (${finding.absent.length} of ${finding.required} absent)`)
      if (finding.ledgerDisagrees) {
        say("    ⚠ the ledger records this file as APPLIED. The ledger is wrong, or the")
        say("      database was changed outside it.")
      }
      if (finding.checksumChanged) {
        say("    ⚠ the file has changed since the checksum in the ledger was recorded;")
        say("      what ran is not what this file now says.")
      }
      // A wholly unapplied migration has nothing absent that the filename does
      // not already say; a PARTIAL one is the subtle case, so it is listed in
      // full. That is the difference between "run this file" and "something in
      // this file did not take".
      const shown = finding.status === "MISSING" ? finding.absent.slice(0, LIST_CAP) : finding.absent
      for (const requirement of shown) {
        const why = requirement.origin === "DECLARED" ? "  [declared by hand]" : ""
        say(`      absent: ${describe(requirement)}${why}`)
      }
      if (shown.length < finding.absent.length) {
        say(`      … and ${finding.absent.length - shown.length} more declared by this file`)
      }
      say(`    → apply: psql "$DATABASE_URL" -f ${migrationsDir}/${finding.migration}`)
      say("")
    }
  }

  const withheld = report.findings.filter((f) => f.status === "WITHHELD")
  if (withheld.length > 0) {
    say("WITHHELD — absent by a recorded decision, not by accident:")
    for (const finding of withheld) {
      say(`  ${finding.migration}`)
      say(`    ${finding.absent.length} of ${finding.required} object(s) absent, as expected.`)
      say(`    reason on record: ${finding.ledger?.note ?? "(none recorded)"}`)
    }
    if (report.strict) {
      say("  --strict was given, so these count as failures.")
    }
    say("")
  }

  const unverifiable = report.findings.filter((f) => f.status === "NO_CHECKABLE_OBJECTS")
  if (unverifiable.length > 0) {
    say("NOT VERIFIABLE FROM THE SCHEMA — these migrations declare no object:")
    for (const finding of unverifiable) {
      const state = finding.ledger
        ? `ledger says ${finding.ledger.state} (${finding.ledger.evidence})`
        : "no ledger record"
      say(`  ${finding.migration} — ${state}`)
    }
    say("")
  }

  const unrecorded = report.findings.filter(
    (f) => f.ledger === null && f.status === "APPLIED" && f.required > 0
  )
  if (unrecorded.length > 0) {
    say("APPLIED BUT UNRECORDED — objects present, no ledger row:")
    for (const finding of unrecorded) say(`  ${finding.migration}`)
    say("  Record them: bun run ops/schema-guard/check.ts mark <file> --applied --by <you>")
    say("")
  }

  if (report.orphanLedgerRows.length > 0) {
    say("LEDGER ROWS WITH NO FILE — the ledger names migrations that are not here:")
    for (const row of report.orphanLedgerRows) say(`  ${row.filename} (${row.state})`)
    say("")
  }

  const unaccounted = report.findings.filter((f) => f.unaccounted.length > 0)
  if (unaccounted.length > 0) {
    say("COVERAGE NOT ACCOUNTED FOR — statements the parser cannot turn into a check,")
    say("and which nobody has declared as uncheckable:")
    say("")
    for (const finding of unaccounted) {
      for (const statement of finding.unaccounted) {
        say(`  ${finding.migration}:${statement.line}  [${statement.category}]`)
        say(`    ${statement.excerpt}`)
        say(`    digest: ${statement.digest}`)
      }
    }
    say("  Add each digest to ACKNOWLEDGED_STATEMENTS in")
    say("  apps/api/src/lib/ubid-schema-guard/declared.ts, with the reason it cannot be")
    say("  checked — or add the object it creates to DECLARED_REQUIREMENTS.")
    say("")
  }

  say(RULE)
  say("What a pass does NOT prove:")
  for (const limit of COVERAGE_LIMITS) say(`  · ${limit}`)
  say(RULE)
  say(`outcome: ${report.outcome} (exit ${report.exitCode})`)

  return out.join("\n")
}
