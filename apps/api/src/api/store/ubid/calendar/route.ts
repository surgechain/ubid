import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import {
  calendarSettings,
  dealCalendar,
  serialiseEntry,
} from "../../../../lib/ubid-calendar/calendar"
import type { SqlRunner } from "../../../../lib/ubid-calendar/types"

/**
 * GET /store/ubid/calendar — the flash-deal calendar.
 *
 * Two lists, both read from real `price_list` rows:
 *   · `upcoming` — deals that have NOT started, by their own `starts_at`,
 *     soonest first.
 *   · `running`  — deals that are on NOW, by their own `ends_at`, soonest to
 *     finish first.
 *
 * Every entry states its `phase` — UPCOMING, RUNNING or ENDED — decided by the
 * server from the stored instants, so a client never works it out and cannot
 * keep a finished deal alive by disagreeing.
 *
 * ⛔ There is deliberately nothing in this response a client could use to
 * restart a timer: no duration, no "resets at", no start-of-countdown. Asked
 * twice, it returns the same two instants. `server_now` is what `starts_in_ms`
 * and `ends_in_ms` were measured against, which is why they are returned
 * together — a device with a skewed clock must count from uBid's instant.
 *
 * ⛔ No price is quoted. An upcoming deal is not yet the effective price, so a
 * figure beside a scheduled start would be a claim the price reader will not
 * honour until the deal opens. The priced shelf is
 * GET /store/ubid/deals/ending-soon, which puts every entry to that reader.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const now = new Date()

  // Fails closed: an unreadable flag yields a calendar that shows nothing.
  const settings = await calendarSettings(knex)
  if (!settings.enabled) {
    return res.json({
      enabled: false,
      server_now: now.toISOString(),
      window_hours: settings.window_hours,
      upcoming: [],
      running: [],
    })
  }

  const calendar = await dealCalendar(knex, {
    window_hours: settings.window_hours,
    limit: settings.limit,
    now,
  })

  res.json({
    enabled: true,
    server_now: calendar.server_now.toISOString(),
    window_hours: calendar.window_hours,
    criteria:
      "published, publicly-priced deals carrying BOTH a real starts_at and a real ends_at, within window_hours of server_now; upcoming ordered by starts_at, running by ends_at",
    upcoming: calendar.upcoming.map(serialiseEntry),
    running: calendar.running.map(serialiseEntry),
  })
}
