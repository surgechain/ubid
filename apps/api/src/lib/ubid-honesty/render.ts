/**
 * The report a supervisor reads.
 *
 * Two things have to be unmissable: which file and line to go look at, and
 * which parts of the system this run did NOT examine. The second is printed
 * first, because it is the one a reader is inclined to skip.
 */

import { COVERAGE_LIMITS } from "./surfaces"
import { tally } from "./verdict"
import type { Finding, HonestyReport } from "./types"

const RULE = "─".repeat(74)

const section = (title: string) => [RULE, title, RULE]

const show = (f: Finding): string[] => {
  const out = [`  ${f.where}  [${f.rule}]`, `    ${f.detail}`]
  if (f.why !== null) out.push(`    acknowledged: ${f.why}`)
  if (f.status !== "ACKNOWLEDGED") out.push(`    → ${f.remedy}`)
  if (f.digest) out.push(`    digest: ${f.digest}`)
  return out
}

export function render(report: HonestyReport): string {
  const out: string[] = []
  const say = (line = "") => out.push(line)
  const counts = tally(report.findings)

  say("uBid honesty audit — every scarcity figure, timer and discount reads real data")
  say(RULE)

  const files = report.coverage.reduce((n, c) => n + c.files, 0)
  const lines = report.coverage.reduce((n, c) => n + c.lines, 0)
  say(
    `Static pass: ${files} file(s), ${lines} code line(s), across ` +
      `${report.coverage.length} of ${report.coverage.length + report.emptySurfaces.length} declared surface(s).`
  )
  say(
    report.staticOnly
      ? "Live pass:   SKIPPED (--static-only). Nothing was verified against the database."
      : "Live pass:   peso-price provenance (via ubid-fx) and ubid_engagement_flag backing."
  )
  if (!report.staticOnly) {
    // Named, not counted. "0 violations" and "nothing was looked at" print the
    // same on a surface nobody enumerated, which is the confusion this whole
    // tool exists to stop making.
    say(
      `  flags ON and examined (${report.flagsExamined.length}): ` +
        (report.flagsExamined.join(", ") || "none")
    )
    say(
      `  flags OFF, so they show a buyer nothing (${report.flagsDisabled.length}): ` +
        (report.flagsDisabled.join(", ") || "none")
    )
  }
  say(
    `Findings:    ${counts.violations} VIOLATION, ${counts.acknowledged} ACKNOWLEDGED, ` +
      `${counts.unchecked} COULD NOT CHECK.`
  )
  say()

  const notChecked = report.findings.filter((f) => f.status === "COULD_NOT_CHECK")
  if (notChecked.length > 0) {
    for (const l of section(
      "COULD NOT CHECK — this run says NOTHING about the following."
    ))
      say(l)
    say("Read each of these as a failure: no claim on these surfaces was verified.")
    say()
    for (const f of notChecked) {
      for (const l of show(f)) say(l)
      say()
    }
  }

  const violations = report.findings.filter((f) => f.status === "VIOLATION")
  if (violations.length > 0) {
    for (const l of section(
      "VIOLATION — a buyer-visible figure that is not read from real data."
    ))
      say(l)
    say()
    for (const f of violations) {
      for (const l of show(f)) say(l)
      say()
    }
  }

  const acknowledged = report.findings.filter((f) => f.status === "ACKNOWLEDGED")
  if (acknowledged.length > 0) {
    for (const l of section(
      `ACKNOWLEDGED — ${acknowledged.length} suspicious shape(s) a person has ruled on by digest.`
    ))
      say(l)
    say("Editing any of these lines invalidates its reason and fails this gate again.")
    say()
    const byRule = new Map<string, Finding[]>()
    for (const f of acknowledged) {
      const list = byRule.get(f.rule) ?? []
      list.push(f)
      byRule.set(f.rule, list)
    }
    for (const [rule, list] of [...byRule].sort()) {
      say(`  ${rule} (${list.length})`)
      for (const f of list) say(`    ${f.where}  ${f.why}`)
      say()
    }
  }

  if (report.staleAcknowledgements.length > 0) {
    for (const l of section(
      "ACKNOWLEDGEMENTS MATCHING NOTHING — a recorded reason with no line left to excuse."
    ))
      say(l)
    say("Either the line was fixed (delete the entry), or it MOVED OUT of the")
    say("declared surfaces and is now running unguarded with a reason attached to")
    say("nothing. Check which before deleting.")
    for (const s of report.staleAcknowledgements) say(`  ${s}`)
    say()
  }

  if (report.orphanFlagDeclarations.length > 0) {
    for (const l of section(
      "FLAG DECLARATIONS WITH NO ROW — declared backing for a flag this database lacks."
    ))
      say(l)
    for (const k of report.orphanFlagDeclarations) say(`  ${k}`)
    say("  Harmless, but it means the declaration is untested here.")
    say()
  }

  for (const l of section("What a PASS does NOT prove:")) say(l)
  for (const limit of COVERAGE_LIMITS) {
    const wrapped = limit.match(/.{1,70}(\s|$)/g) ?? [limit]
    say(`  · ${wrapped[0].trim()}`)
    for (const rest of wrapped.slice(1)) say(`    ${rest.trim()}`)
  }
  say(RULE)
  say(
    `outcome: ${report.outcome} (exit ${report.exitCode})` +
      (report.outcome === "NOT_CHECKED"
        ? " — NOT a pass, and not a failure either: part of the surface was not examined."
        : "")
  )

  return out.join("\n")
}
