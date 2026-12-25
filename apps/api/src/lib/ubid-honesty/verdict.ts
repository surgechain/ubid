/**
 * Combining the two passes and deciding the exit code.
 *
 * Precedence, and the order is the point:
 *
 *   NOT_CHECKED (3)  something was not examined
 *   DISHONEST   (1)  something was examined and breaks the rule
 *   HONEST      (0)  everything declared was examined and holds
 *
 * NOT_CHECKED outranks DISHONEST. A run that could not reach the database, or
 * found a surface directory missing, or met an enabled flag nobody has declared
 * backing for, has not earned the right to report either verdict about that
 * part of the system — and the exit code is read by things that do not read
 * prose. Every violation is still printed; only the code takes the loudest.
 */

import { ACKNOWLEDGED_HITS } from "./acknowledged"
import type { Finding, HonestyReport, Outcome, SurfaceCoverage } from "./types"
import { EXIT, isUnchecked, isViolation } from "./types"

export type CombineInput = {
  findings: Finding[]
  coverage: SurfaceCoverage[]
  emptySurfaces: string[]
  seenDigests: Set<string>
  orphanFlagDeclarations: string[]
  flagsExamined: string[]
  flagsDisabled: string[]
  /** True when --static-only was given: the live pass was deliberately skipped. */
  staticOnly: boolean
}

export function combine(input: CombineInput): HonestyReport {
  const findings = [...input.findings].sort(
    (a, b) =>
      Number(isUnchecked(b)) - Number(isUnchecked(a)) ||
      Number(isViolation(b)) - Number(isViolation(a)) ||
      a.where.localeCompare(b.where) ||
      a.rule.localeCompare(b.rule)
  )

  /**
   * An acknowledgement whose digest the scan never produced is either a line
   * that was fixed — in which case the waiver should go — or a line that MOVED
   * OUT of the scanned surfaces, which means a reason is now attached to
   * nothing while the code it excused still runs. Reported, never auto-pruned.
   */
  const staleAcknowledgements = ACKNOWLEDGED_HITS.filter(
    (a) => !input.seenDigests.has(a.digest)
  ).map((a) => `${a.digest}  ${a.where}`)

  let outcome: Outcome = "HONEST"
  if (findings.some(isViolation)) outcome = "DISHONEST"
  if (findings.some(isUnchecked)) outcome = "NOT_CHECKED"

  // --static-only is itself a declaration that half the audit did not run. It
  // can report what the static pass found, and it can never report a pass.
  if (input.staticOnly && outcome === "HONEST") outcome = "NOT_CHECKED"

  return {
    outcome,
    exitCode: EXIT[outcome],
    findings,
    coverage: input.coverage,
    emptySurfaces: input.emptySurfaces,
    staleAcknowledgements,
    orphanFlagDeclarations: input.orphanFlagDeclarations,
    flagsExamined: input.flagsExamined,
    flagsDisabled: input.flagsDisabled,
    staticOnly: input.staticOnly,
  }
}

export const tally = (findings: Finding[]) => ({
  violations: findings.filter(isViolation).length,
  acknowledged: findings.filter((f) => f.status === "ACKNOWLEDGED").length,
  unchecked: findings.filter(isUnchecked).length,
})
