/**
 * When the demo popup may open.
 *
 * ⛔ THIS IS NOT A FREQUENCY CAP. It is a courtesy: it stops the popup greeting
 * the same browser twice in one day. A private window, a second browser or
 * clearing site data resets it, and nothing server-side records that it was
 * shown. That is acceptable only because the demo preview pays NOTHING. If a
 * wheel is ever wired to real credit, the "once per day" promise must be made
 * by the API against the account, never here.
 *
 * 🔑 The day boundary is Manila's, not the viewer's: uBid sells in the
 * Philippines, so "today" should turn over at midnight PHT for everyone.
 * PH has no daylight saving, so a fixed +08:00 offset is exact, not an
 * approximation.
 */

export const POPUP_STORAGE_KEY = "ubid.demo-wheel.last-shown"

const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000

/** The Manila calendar day (YYYY-MM-DD) that an instant falls in. */
export const manilaDay = (nowMs: number): string =>
  new Date(nowMs + MANILA_OFFSET_MS).toISOString().slice(0, 10)

/**
 * A URL override, for showing the demo on demand.
 *
 * 🔑 WHY THIS EXISTS. The day rule below is invisible: once a browser has been
 * shown the popup, nothing on the page explains why it does not come back, and
 * the owner demonstrating this cannot clear site data in front of an audience.
 * `?wheel=1` forces it open, `?wheel=0` keeps it shut, and neither is sticky —
 * they last exactly as long as the URL does.
 */
export type WheelOverride = "force" | "suppress" | null

export const overrideFrom = (search: string): WheelOverride => {
  const value = new URLSearchParams(search).get("wheel")
  if (value === "1") return "force"
  if (value === "0") return "suppress"
  return null
}

/**
 * Whether to open, given what the browser has stored.
 *
 * Anything unparseable or unexpected counts as "not shown today" and the popup
 * opens: a corrupt value must not be able to suppress the demo silently, which
 * would look like the feature is broken rather than suppressed.
 */
export const shouldOpen = (
  nowMs: number,
  stored: string | null,
  override: WheelOverride = null
): boolean => {
  if (override === "force") return true
  if (override === "suppress") return false
  return stored !== manilaDay(nowMs)
}
