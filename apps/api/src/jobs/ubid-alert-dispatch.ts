import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import type { Logger, MedusaContainer } from "@medusajs/framework/types"

import { dispatchAlerts } from "../lib/ubid-alerts/dispatch"
import type { DispatchSink } from "../lib/ubid-alerts/dispatch"
import type { SqlRunner } from "../lib/ubid-alerts/types"

/**
 * The pass that actually sends the alerts (Phase 10, closing the gap Phases 3
 * and 4 left).
 *
 * 🚨 WHY THIS FILE EXISTS. `ubid-alerts` and `ubid-calendar` decided and
 * claimed correctly and NOTHING called them: `runAlerts`, `deliverAlerts` and
 * `claimDueDealStarts` had no caller in the monorepo outside their own test
 * suites. Price-drop, back-in-stock and deal-start alerts were unreachable from
 * any route, subscriber or job. This is the caller.
 *
 * It resolves the container exactly as `subscribers/order-confirmation-notify.ts`
 * does — `PG_CONNECTION`, `Modules.NOTIFICATION`, `LOGGER`, `process.env` — and
 * does no work of its own. Every rule lives in the lane modules.
 *
 * ⛔ SAFE AT ANY FREQUENCY, and safe against production:
 *   · Every alert class is behind its own flag, all default OFF and all failing
 *     closed, so a pass on a deployment that has switched nothing on issues no
 *     queries and writes nothing.
 *   · Each claim is an `INSERT … ON CONFLICT (dedupe_key) DO NOTHING`, so a
 *     pass that overlaps another worker's — Medusa v2 schedules a job on EVERY
 *     worker — claims nothing twice and therefore sends nothing twice.
 *   · Delivery is Medusa's notification module, whose provider registration
 *     fails closed without credentials; an unconfigured deployment records a
 *     `failure` row rather than reporting a success nobody received.
 *   · It reads carts and subscriptions and writes only to its own claim tables.
 *     Nothing here is on a browsing or checkout path.
 */
export default async function ubidAlertDispatch(container: MedusaContainer) {
  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER)
  const sql = container.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const notifications = container.resolve<DispatchSink>(Modules.NOTIFICATION)

  let result: Awaited<ReturnType<typeof dispatchAlerts>>
  try {
    result = await dispatchAlerts({ sql, notifications, logger, env: process.env })
  } catch (e) {
    // Reached only by the up-front `assertEmailNotFaked` refusal or a container
    // problem — every lane catches its own. Loud, because a deployment that
    // would record buyers as notified by a logging provider must be noticed,
    // and NOT rethrown: a scheduled job that throws on every tick buries the
    // one line that says why.
    logger.error(
      `[ubid-alerts] dispatch refused before any alert was claimed: ` +
        `${e instanceof Error ? e.message : String(e)}`
    )
    return
  }

  const total = result.sent.length
  const claimed = result.lanes.reduce((n, l) => n + l.claimed, 0)
  const skipped = result.lanes.reduce((n, l) => n + l.skipped, 0)

  // Quiet when there was nothing to do, so the log stays readable at a
  // five-minute cadence with every flag off.
  if (total || claimed || skipped) {
    logger.info(
      `[ubid-alerts] dispatch claimed=${claimed} sent=${total} skipped=${skipped} — ` +
        result.lanes
          .map((l) => `${l.lane}: ${l.sent.length}/${l.claimed}`)
          .join(", ")
    )
  }

  // A claimed alert that was not sent is a buyer who will never hear about this
  // movement: the claim is the dedupe, so there is no second attempt. That is
  // the deliberate trade, and it is worth a line rather than a silence.
  const unsent = claimed - total
  if (unsent > 0) {
    logger.error(
      `[ubid-alerts] ${unsent} alert(s) were CLAIMED but not handed to the notification module. ` +
        `They will not be retried — inspect the failing lane(s) below. ` +
        result.lanes
          .filter((l) => l.failed)
          .map((l) => `${l.lane}: ${l.failed}`)
          .join("; ")
    )
  }
}

export const config = {
  name: "ubid-alert-dispatch",
  // Matches the other two uBid sweeps. A buyer told about a flash deal twenty
  // minutes after it opened has been told late; five minutes is prompt enough
  // for every class here, and the pass costs nothing when the flags are off.
  schedule: "*/5 * * * *",
}
