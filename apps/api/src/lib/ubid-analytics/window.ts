/**
 * Window parsing for the analytics reads.
 *
 * Lives in the lib rather than beside the routes so the boundary rules — a
 * half-open interval, an explicit cap, a refusal rather than a silent clamp —
 * are tested once and shared by every report.
 */

/** The longest window a single report will scan. */
export const MAX_WINDOW_DAYS = 180
export const DEFAULT_WINDOW_DAYS = 7

export type WindowResult =
  | { ok: true; since: Date; until: Date }
  | { ok: false; message: string }

const parse = (value: unknown): Date | null => {
  if (typeof value !== "string" || !value.trim()) return null
  const d = new Date(value.trim())
  return Number.isNaN(d.getTime()) ? null : d
}

/**
 * Resolve `since` / `until` into a half-open [since, until) interval.
 *
 * Half-open on purpose: two adjacent windows then partition the rows exactly
 * once each, so a weekly report cannot double-count the row that lands on a
 * boundary — and a funnel whose weeks do not add up to its month is the sort of
 * discrepancy that makes an operator stop trusting all of it.
 *
 * An over-long or inverted window is REFUSED, not clamped. Silently trimming
 * 400 days to 180 answers a different question than the one asked and says
 * nothing about having done so.
 */
export const resolveWindow = (
  query: Record<string, unknown>,
  now: Date = new Date()
): WindowResult => {
  const until = query.until === undefined ? now : parse(query.until)
  if (!until) {
    return { ok: false, message: "until must be an ISO 8601 timestamp." }
  }
  const since =
    query.since === undefined
      ? new Date(until.getTime() - DEFAULT_WINDOW_DAYS * 86_400_000)
      : parse(query.since)
  if (!since) {
    return { ok: false, message: "since must be an ISO 8601 timestamp." }
  }
  if (since.getTime() >= until.getTime()) {
    return { ok: false, message: "since must be strictly before until." }
  }
  const days = (until.getTime() - since.getTime()) / 86_400_000
  if (days > MAX_WINDOW_DAYS) {
    return {
      ok: false,
      message: `A window may span at most ${MAX_WINDOW_DAYS} days; this one spans ${Math.ceil(days)}. Ask for a narrower window rather than being given a trimmed one.`,
    }
  }
  return { ok: true, since, until }
}
