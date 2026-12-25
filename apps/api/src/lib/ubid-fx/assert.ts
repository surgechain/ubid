/**
 * F-38 · The launch assertion.
 *
 * One callable check that answers: may uBid launch peso prices?
 *
 *   NO while any BUYER-VISIBLE peso price is UNKNOWN.
 *   NO while any BUYER-VISIBLE peso price sits in a constant-ratio population
 *      that no recorded rate explains.
 *   NO when the gate could not look at all.
 *
 * ⛔ It is deliberately NOT wired into a cart, a price read or any request
 * path. Today 1,112 of 1,214 live peso prices would fail it, so calling this
 * from the storefront would take the dev site down — which the owner's ruling
 * rules out. It is wired where a launch is actually decided: a command an
 * operator or CI runs (ops/fx/check.ts), alongside ops/schema-guard/check.ts.
 *
 * Exit-code contract, same shape as the schema guard:
 *   0  no buyer-visible peso price is UNKNOWN or unexplained-constant-ratio
 *   1  the gate FAILS — reasons are printed
 *   3  the gate could NOT be checked. This is not a pass.
 */

import { detect } from "./detect"
import { FxGateNotChecked } from "./errors"
import { probeObjects, type SqlRunner } from "./sql"
import type { DetectorReport, LaunchVerdict } from "./types"

export const EXIT_PASS = 0
export const EXIT_FAIL = 1
export const EXIT_UNCHECKED = 3

/** The verdict, from a report already gathered. */
export function verdictFrom(report: DetectorReport): LaunchVerdict {
  if (!report.probed) {
    return {
      pass: false,
      probed: false,
      reasons: [
        "the gate could not read the live data, so nothing was verified; a gate that could not look is NOT a pass",
      ],
      report,
    }
  }

  const reasons: string[] = []

  const unknownVisible = report.unprovenanced.filter((u) => u.buyer_visible)
  if (unknownVisible.length > 0) {
    reasons.push(
      `${unknownVisible.length} buyer-visible PHP price(s) have NO provenance record (UNKNOWN): ` +
        `${unknownVisible
          .slice(0, 5)
          .map((u) => `${u.price_id} (₱${u.amount})`)
          .join(", ")}${unknownVisible.length > 5 ? ", …" : ""}. ` +
        `Each must trace to a seller-set price or to a recorded FX observation with a rate and a date.`
    )
  }

  for (const finding of report.multipliers) {
    if (finding.buyer_visible_unexplained > 0) {
      reasons.push(
        `${finding.buyer_visible_unexplained} buyer-visible PHP price(s) are multiplier-derived: ${finding.description}`
      )
    }
  }

  return { pass: reasons.length === 0, probed: true, reasons, report }
}

/** Read the live data and rule on it. Read-only; writes nothing, ever. */
export async function assessLaunchGate(db: SqlRunner): Promise<LaunchVerdict> {
  const { absent } = await probeObjects(db)
  if (absent.length > 0) {
    return {
      pass: false,
      probed: false,
      reasons: [
        `the gate's own schema is absent (${absent.join(", ")}); apply ` +
          `ops/migrations/2026-12-25-ubid-fx-provenance.sql, then re-run. ` +
          `Until then no peso price can be shown to have any provenance at all.`,
      ],
      report: (await detect(db)) as DetectorReport,
    }
  }
  return verdictFrom(await detect(db))
}

/**
 * The throwing form, for a caller that wants a refusal rather than a verdict
 * — a deploy step, a release script, a future checkout gate once the peso
 * catalogue is clean. Raises a NOT_ALLOWED MedusaError so the message
 * survives the HTTP layer intact instead of becoming a bare 500.
 */
export async function assertLaunchGate(db: SqlRunner): Promise<void> {
  const verdict = await assessLaunchGate(db)
  if (verdict.pass) return
  throw new FxGateNotChecked(
    verdict.probed
      ? `peso prices are not launchable:\n  - ${verdict.reasons.join("\n  - ")}`
      : verdict.reasons.join("; ")
  )
}

export const exitCodeFor = (verdict: LaunchVerdict): number =>
  !verdict.probed ? EXIT_UNCHECKED : verdict.pass ? EXIT_PASS : EXIT_FAIL
