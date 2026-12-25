/**
 * F-38 · The report an operator reads.
 *
 * Counts first, because the headline number is the one the roadmap tracks:
 * how many buyer-visible peso prices trace to something real.
 */

import type { LaunchVerdict } from "./types"

export function render(verdict: LaunchVerdict): string {
  const r = verdict.report
  const lines: string[] = []

  lines.push("uBid F-38 peso price provenance gate (ADR-004 ruling 8)")
  lines.push("")

  if (!r.probed) {
    lines.push("  UNCHECKED — the live data was not read.")
    for (const reason of verdict.reasons) lines.push(`    ${reason}`)
    lines.push("")
    lines.push("  An unchecked gate is NOT a pass.")
    return lines.join("\n")
  }

  const provenanced = r.by_basis.SELLER_SET + r.by_basis.FX_CONVERTED
  lines.push(`  live PHP prices          ${r.php_prices}`)
  lines.push(`  buyer-visible            ${r.buyer_visible_php_prices}`)
  lines.push(`  SELLER_SET               ${r.by_basis.SELLER_SET}`)
  lines.push(`  FX_CONVERTED             ${r.by_basis.FX_CONVERTED}`)
  lines.push(`  UNKNOWN (no record)      ${r.by_basis.UNKNOWN}`)
  lines.push(
    `  provenanced              ${provenanced} of ${r.php_prices}` +
      (r.php_prices > 0
        ? ` (${Math.round((provenanced / r.php_prices) * 100)}%)`
        : "")
  )
  if (r.orphaned_provenance.length > 0) {
    lines.push(
      `  orphaned records         ${r.orphaned_provenance.length} (provenance for a price that is gone; reported, not deleted)`
    )
  }
  lines.push("")

  if (r.multipliers.length === 0) {
    lines.push("  constant-ratio populations: none found.")
  } else {
    lines.push("  constant-ratio populations:")
    for (const f of r.multipliers) {
      const flag = f.buyer_visible_unexplained > 0 ? "FAIL" : "ok  "
      lines.push(
        `    [${flag}] ${f.kind} ${f.scope}${f.scope_id ? ` ${f.scope_id}` : ""} ` +
          `ratio ${f.ratio} vs ${f.source_currency}: ${f.prices} price(s), ` +
          `${f.unexplained_prices} unexplained, ${f.buyer_visible_unexplained} of those buyer-visible`
      )
      lines.push(`             ${f.description}`)
    }
  }
  lines.push("")

  if (verdict.pass) {
    lines.push("  PASS — every buyer-visible peso price traces to a seller-set")
    lines.push("         price or to a recorded FX observation.")
  } else {
    lines.push("  FAIL — uBid does not launch peso prices in this state:")
    for (const reason of verdict.reasons) lines.push(`    - ${reason}`)
  }

  return lines.join("\n")
}
