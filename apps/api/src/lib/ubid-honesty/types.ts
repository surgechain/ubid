/**
 * The vocabulary of the honesty audit.
 *
 * This build has one hard design rule: every scarcity figure, timer and
 * discount a buyer sees reads REAL data. No random numbers, no padding, no
 * floor under a displayed count, no timer that restarts, and no discount
 * percentage the substantiated-discount guard (C-12,
 * apps/api/src/lib/ubid-price-history/index.ts `substantiateDiscount`) did not
 * produce. Until now that rule lived in file comments, unit specs and review
 * memory — none of which fail a build.
 *
 * THREE OUTCOMES PER FINDING, and keeping them apart is the whole point:
 *
 *   VIOLATION        something was examined and it breaks the rule.
 *   ACKNOWLEDGED     something was examined, it matches a suspicious shape,
 *                    and a human has recorded by digest why it is honest.
 *   COULD_NOT_CHECK  the audit did not examine it. Never a pass. A gate that
 *                    reports success for what it did not look at is worse than
 *                    no gate, because it manufactures confidence.
 */

export type Status = "VIOLATION" | "ACKNOWLEDGED" | "COULD_NOT_CHECK"

export type Pass = "STATIC" | "LIVE"

export type RuleId =
  | "MATH_RANDOM"
  | "DISPLAY_FLOOR"
  | "ZERO_FOR_UNKNOWN"
  | "CATCH_RETURNS_ZERO"
  | "DISCOUNT_OUTSIDE_GUARD"
  | "CLIENT_CLOCK_TIMER"
  | "SURFACE_EMPTY"
  | "SURFACE_UNREADABLE"
  | "FX_PROVENANCE"
  | "FLAG_BACKING"
  | "FLAG_UNDECLARED"
  | "LIVE_UNREACHABLE"

export type Finding = {
  pass: Pass
  rule: RuleId
  status: Status
  /** `path:line` for a static hit; a check name for a live one. */
  where: string
  /** What was seen, in one line. */
  detail: string
  /**
   * sha256 prefix of the normalised evidence. The key an acknowledgement is
   * filed under, so EDITING an acknowledged line invalidates its waiver and the
   * gate asks for it again. Coverage can be declined; it cannot rot.
   */
  digest: string
  /** The recorded reason, when ACKNOWLEDGED. */
  why: string | null
  /** What a human has to do about it. */
  remedy: string
}

export type Outcome = "HONEST" | "DISHONEST" | "NOT_CHECKED"

/**
 * NOT_CHECKED outranks DISHONEST on purpose. A run that failed to examine part
 * of the surface cannot be reported as a clean bill, and cannot be reported as
 * a known-bad one either: the only true statement is "I did not look". Every
 * violation is still printed, so nothing is hidden by the precedence — only the
 * exit code takes the loudest of the three.
 */
export const EXIT: Record<Outcome, number> = {
  HONEST: 0,
  DISHONEST: 1,
  NOT_CHECKED: 3,
}

export type SurfaceCoverage = {
  surface: string
  files: number
  /** Physical lines of code examined, comments and string bodies removed. */
  lines: number
}

export type HonestyReport = {
  outcome: Outcome
  exitCode: number
  findings: Finding[]
  coverage: SurfaceCoverage[]
  /** Surfaces declared in surfaces.ts that resolved to no file at all. */
  emptySurfaces: string[]
  /** Acknowledgements whose digest no longer appears anywhere. */
  staleAcknowledgements: string[]
  /** Flags declared in acknowledged.ts with no row in the database. */
  orphanFlagDeclarations: string[]
  /** Enabled flags whose backing the live pass actually evaluated. */
  flagsExamined: string[]
  /** Flags that are off, and therefore show a buyer nothing. */
  flagsDisabled: string[]
  staticOnly: boolean
}

export const isViolation = (f: Finding): boolean => f.status === "VIOLATION"
export const isUnchecked = (f: Finding): boolean => f.status === "COULD_NOT_CHECK"
