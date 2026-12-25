import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Logger } from "@medusajs/framework/types"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { funnelFor } from "../../../../../lib/ubid-analytics/funnel"
import type { SqlRunner } from "../../../../../lib/ubid-analytics/types"
import { clientVariantAttempt } from "../../../../../lib/ubid-analytics/variants"
import { resolveWindow } from "../../../../../lib/ubid-analytics/window"

/**
 * GET /admin/ubid/analytics/funnel — sessions → views → adds → checkouts →
 * orders, over a window, by flag state and A/B arm.
 *
 * ⛔ OPERATOR ONLY, AND THERE IS NO STORE TWIN. Funnel counts are uBid's
 * commercial data: how many people are in the building, how many of them buy,
 * and how well a mechanic converts. A buyer has no business reading it, and a
 * competitor with a storefront session has less. `/admin/*` is authenticated by
 * the framework; the absence of a `/store` route is the other half of the rule.
 *
 * ⛔ NOTHING HERE TURNS AN UNKNOWN INTO A NUMBER. Each stage comes back with a
 * `state`, and a client that renders `count` while ignoring `state` renders
 * blanks rather than falsehoods. The route does not fill, default or coalesce
 * any count on its way out.
 *
 * 🔑 A VARIANT CANNOT BE ASKED FOR. `split_by` names a FLAG, and the arms come
 * from that flag's own config; there is no parameter by which a caller can
 * nominate an arm, and a request carrying one is refused rather than ignored —
 * see `clientVariantAttempt`. Silently ignoring it would leave a caller
 * believing it had pinned something.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const logger = req.scope.resolve<Logger>(ContainerRegistrationKeys.LOGGER)

  const query = (req.query ?? {}) as Record<string, unknown>

  const smuggled = clientVariantAttempt(query)
  if (smuggled) {
    return res.status(400).json({
      message: `"${smuggled}" is not accepted. Variant assignment is decided server-side from a per-experiment secret and cannot be chosen, hinted at, or overridden by a caller.`,
    })
  }

  const window = resolveWindow(query)
  if (!window.ok) {
    return res.status(400).json({ message: window.message })
  }

  const flag_key =
    typeof query.split_by === "string" ? query.split_by.trim().toLowerCase() : null
  const offer_id = typeof query.offer_id === "string" ? query.offer_id.trim() : null

  try {
    const report = await funnelFor(knex, {
      since: window.since,
      until: window.until,
      flag_key,
      offer_id,
    })
    return res.json({ server_now: new Date().toISOString(), ...report })
  } catch (e) {
    // 🔑 A 500, not an empty funnel. A report of zeroes returned because the
    // reader broke is the single failure this whole module exists to prevent,
    // and it is the one an operator would never catch.
    logger.error(
      `[ubid-analytics] funnel read failed: ${e instanceof Error ? e.message : String(e)}`
    )
    return res.status(500).json({
      message:
        "The funnel could not be read. No counts are returned, because zero and unknown are not the same answer.",
    })
  }
}
