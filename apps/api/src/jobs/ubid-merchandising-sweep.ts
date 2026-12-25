import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Logger, MedusaContainer } from "@medusajs/framework/types"

import {
  expiredButActiveLists,
  sweepExpiredPriceLists,
} from "../lib/ubid-merchandising"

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

  const stale = await expiredButActiveLists(knex)
  if (stale.length) {
    logger.info(
      `[ubid-merchandising] ${stale.length} price list(s) past their window still carry status='active': ` +
        stale.map((s) => `${s.id} (ended ${s.ends_at.toISOString()})`).join(", ")
    )
  }

  const { swept } = await sweepExpiredPriceLists(knex)
  if (swept.length) {
    logger.info(
      `[ubid-merchandising] demoted ${swept.length} expired price list(s) to draft`
    )
  }

  // The detector and the sweeper carry the same predicate in two places. A
  // list the detector saw and the sweeper left alone means they have drifted
  // apart, which is a defect in this module rather than a stale list.
  const unswept = stale.filter((s) => !swept.includes(s.id))
  if (unswept.length) {
    logger.error(
      `[ubid-merchandising] ${unswept.length} expired price list(s) were detected but NOT demoted: ` +
        `${unswept.map((s) => s.id).join(", ")}. The window filter still protects buyers on reads that ` +
        `go through ubid-merchandising, but expiredButActiveLists and sweepExpiredPriceLists disagree.`
    )
  }
}

export const config = {
  name: "ubid-merchandising-sweep",
  // A window that has closed should stop being published within minutes, and
  // the pass costs one indexed UPDATE that matches nothing when no deal ended.
  schedule: "*/5 * * * *",
}
