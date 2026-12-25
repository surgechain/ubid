/**
 * Phase 4 · shared shapes for the flash-deal calendar, the "notify me when it
 * starts" promise, and the seller's conversion view.
 *
 * ⛔ There is no `duration_ms` in any shape here, and there never may be. A
 * duration is what lets a client synthesise a *new* end time, and a timer that
 * restarts is the fake-urgency pattern this build refuses. Every shape below
 * carries the deal's two real instants, plus figures derived from the server's
 * own `now` — which the caller is handed alongside them, so a device with a
 * skewed clock counts from uBid's instant rather than its own.
 */

/** The same `knex.raw` seam the rest of the uBid lanes test against. */
export type SqlRunner = {
  raw: (
    sql: string,
    binds?: Record<string, unknown>
  ) => Promise<{ rows: Array<Record<string, unknown>> }>
}

/**
 * Where a deal is in its own window, decided by the SERVER from the stored
 * instants. A client is never asked to work this out, and cannot keep a
 * finished deal alive by disagreeing.
 */
export type DealPhase = "UPCOMING" | "RUNNING" | "ENDED"

/**
 * One deal's position on the calendar.
 *
 * 🔑 Both instants are required. A deal missing either has NO calendar entry:
 * there is nothing to schedule without a start, and nothing to count down
 * without an end. That excludes no flash deal — C-9's `createFlashDeal`
 * refuses to write one without both — only open-ended price lists, which are
 * not deals and have no calendar position.
 */
export interface CalendarEntry {
  price_list_id: string
  /** The offers this deal prices. Real, visible, and the seller's own. */
  offer_ids: string[]
  /** The deal's own `starts_at`, to the millisecond. */
  starts_at: Date
  /** The deal's own `ends_at`, to the millisecond. */
  ends_at: Date
  /** Stated by the server, from the two instants above and nothing else. */
  phase: DealPhase
  /** Server-computed against `server_now`; zero once started, never negative. */
  starts_in_ms: number
  /** Server-computed against `server_now`; zero once ended, never negative. */
  ends_in_ms: number
}

/** What the calendar surface answers with. */
export interface DealCalendar {
  /** uBid's instant. Every `*_in_ms` above was measured against this. */
  server_now: Date
  /** How far ahead the calendar looked. A horizon, never a countdown. */
  window_hours: number
  /** Soonest to start, first. */
  upcoming: CalendarEntry[]
  /** Soonest to end, first. */
  running: CalendarEntry[]
}

/** A buyer's standing request to be told when one deal begins. */
export interface DealStartSubscription {
  id: string
  customer_id: string
  price_list_id: string
  created_at: Date
  cancelled_at: Date | null
}

/** A subscription plus the address an announcement would need. */
export interface DealStartRecipient extends DealStartSubscription {
  /** From `customer.email`. Null means the promise is unkeepable. */
  email: string | null
}

/**
 * A deal that has GENUINELY started, for a buyer who asked to be told.
 *
 * `started_at` is the deal's own `starts_at` — never the instant the pass ran.
 * It is the identity of this start and the thing the dedupe key is built from.
 */
export interface DealStartAlert {
  alert_type: "DEAL_STARTED"
  subscription_id: string
  customer_id: string
  price_list_id: string
  offer_ids: string[]
  to: string
  started_at: Date
  ends_at: Date
  /** `ubid-deal-start:<subscription>:<started_at ISO>`. One start, one key. */
  dedupe_key: string
}

/** Why a live watch produced nothing on this pass. */
export type DealStartSkipReason =
  | "opted_out"
  | "not_started"
  | "already_ended"
  | "deal_unavailable"
  | "unaddressable"
  | "already_notified"

export interface SkippedDealStart {
  subscription_id: string
  price_list_id: string
  reason: DealStartSkipReason
}

export interface DealStartRunResult {
  /** Claimed, unsent, and owed to a buyer. */
  claimed: DealStartAlert[]
  /** Every live watch that produced nothing, and why. */
  skipped: SkippedDealStart[]
  /** uBid's clock, so a caller reasons from the same instant the pass did. */
  server_now: Date
}

/**
 * A seller's own deal, with the units that moved inside its window and the
 * units that moved in an equal stretch of time immediately before it.
 *
 * 🔑 `units_in_window` and `units_before_window` are `null` when there is no
 * number to show, and the two reasons are told apart explicitly rather than
 * both collapsing into `0`:
 *   · `read_failed`  — the order read threw. Unknown is not zero.
 *   · `measurable: false` — the window has not opened yet. Nothing has had the
 *     chance to happen, so there is nothing to report either.
 *
 * ⛔ There is no ratio, multiple or "+N% uplift" field. A conversion multiple
 * computed off a zero baseline is a number with no meaning, and a seller can
 * divide two real integers without uBid inventing a third.
 */
export interface DealConversion {
  price_list_id: string
  seller_id: string
  offer_ids: string[]
  starts_at: Date
  ends_at: Date
  phase: DealPhase
  /** The part of the deal's window that has actually happened: [from, to). */
  window_from: Date
  window_to: Date
  /** The equal-length stretch immediately before the deal opened: [from, to). */
  baseline_from: Date
  baseline_to: Date
  /** How much of the window has elapsed. Measured, not configured. */
  elapsed_ms: number
  measurable: boolean
  read_failed: boolean
  units_in_window: number | null
  units_before_window: number | null
}
