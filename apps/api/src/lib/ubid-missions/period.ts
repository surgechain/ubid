import { dayKeyFor } from "../ubid-engagement/checkin"

import type { MissionDefinition } from "./types"

/**
 * A mission's day is the PH calendar date, borrowed from the check-in streak
 * rather than reimplemented, so a buyer's "today" means one thing across every
 * engagement surface. A rolling 24-hour window would drift later each day until
 * the qualifying moment fell off the end.
 */
export { dayKeyFor }

/** Daily missions reset at local midnight; 'ONCE' missions never reset. */
export const ONCE_PERIOD_KEY = "once"

/** The epoch floor for a 'ONCE' mission's window: all of recorded history. */
const BEGINNING = new Date(0)

export const periodKeyFor = (
  definition: Pick<MissionDefinition, "period">,
  at: Date
): string => (definition.period === "ONCE" ? ONCE_PERIOD_KEY : dayKeyFor(at))

/**
 * The half-open [from, to) window a mission's evidence must fall inside.
 *
 * For a daily mission this is the PH calendar day, expressed in UTC so the
 * comparison happens against `occurred_at` directly. For a 'ONCE' mission it is
 * everything up to the end of today — a profile completed last month still
 * counts, because the mission is about the state, not about when it was reached.
 */
export const periodWindow = (
  definition: Pick<MissionDefinition, "period">,
  at: Date
): { from: Date; to: Date } => {
  const { from, to } = dayWindow(dayKeyFor(at))
  return definition.period === "ONCE" ? { from: BEGINNING, to } : { from, to }
}

/** The UTC instants a PH calendar date starts and ends at. */
export const dayWindow = (day_key: string): { from: Date; to: Date } => {
  // 00:00 in Manila is 16:00 UTC the previous day. The Philippines does not
  // observe DST, so the fixed offset is exact rather than approximate.
  const from = new Date(`${day_key}T00:00:00Z`)
  from.setUTCHours(from.getUTCHours() - 8)
  const to = new Date(from.getTime() + 24 * 3600_000)
  return { from, to }
}
