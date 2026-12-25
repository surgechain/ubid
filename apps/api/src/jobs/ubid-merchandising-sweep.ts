import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Logger, MedusaContainer } from "@medusajs/framework/types"

import { sweepExpiredPriceLists } from "../lib/ubid-merchandising"

/**
 * Close a promotion's window structurally (ADR-013 §9.1, closing D-2).
 *
 * Nothing in Medusa demotes a sale price list when its window closes, so
 * `status = 'active'` means "a seller published this once", not "this is in
 * force now". Every read through `ubid-merchandising` already filters on the
 * window, so this is the second of two independent guards: it makes a read
 * that bypasses that module wrong about less.
 *
 * Safe at any frequency, and safe against production: it only touches lists
 * whose `ends_at` has genuinely passed, which by definition price nothing, and
 * a second run over an already-swept list demotes nothing.
 */
export default async function ubidMerchandisingSweep(container: MedusaContainer) {
  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER)
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)

  // One statement detects and demotes, so what this worker saw and what it
  // swept are the same snapshot. A second worker running the same cron sees
  // nothing left to do rather than a list this one has already handled.
  const { swept, expired, undemoted } = await sweepExpiredPriceLists(knex)

  if (expired.length) {
    logger.info(
      `[ubid-merchandising] ${expired.length} price list(s) past their window still carried status='active': ` +
        expired.map((s) => `${s.id} (ended ${s.ends_at.toISOString()})`).join(", ")
    )
  }
  if (swept.length) {
    logger.info(
      `[ubid-merchandising] demoted ${swept.length} expired price list(s) to draft`
    )
  }

  // A list this statement saw as expired and left active anyway. The detection
  // and the demotion share one predicate and one instant, so a concurrent
  // worker cannot produce this — only a genuine defect in the statement can,
  // which is what makes the error worth logging.
  if (undemoted.length) {
    logger.error(
      `[ubid-merchandising] ${undemoted.length} expired price list(s) were detected but NOT demoted: ` +
        `${undemoted.map((s) => s.id).join(", ")}. The window filter still protects buyers on reads that ` +
        `go through ubid-merchandising, but the sweep's detection and demotion halves disagree.`
    )
  }
}

export const config = {
  name: "ubid-merchandising-sweep",
  // A window that has closed should stop being published within minutes, and
  // the pass costs one indexed UPDATE that matches nothing when no deal ended.
  schedule: "*/5 * * * *",
}
