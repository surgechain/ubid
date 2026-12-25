/**
 * The shapes the rewards surfaces render.
 *
 * Every type here is a TRANSCRIPTION of something the server already returns —
 * not a shape invented for the convenience of a component. Each one names the
 * module it was copied from so a reader can check it, because the whole point of
 * these surfaces is that the buyer sees what the server decided and nothing else.
 *
 *   wallet    ← apps/api/src/api/store/ubid/wallet/route.ts
 *   missions  ← apps/api/src/api/store/ubid/missions/route.ts
 *   wheel     ← apps/api/src/api/store/ubid/wheel/route.ts  (+ wheel/spin)
 *   check-in  ← apps/api/src/api/store/ubid/checkin/route.ts
 *
 * ⚠️ `WheelState` and `CheckinState` are not quite a library return type: their
 * routes wrap the engine's own shape with the fields only a request can answer
 * — the feature flag's `enabled`, and for the wheel `can_spin` and `signed_in`,
 * which are the server's ruling on THIS caller. Anything added here has to be a
 * field the route actually sends; a component cannot widen the payload by
 * widening the type, and a field the route does not send arrives `undefined`
 * however this file declares it.
 */

/** Minor units — centavos. Never divide these anywhere but `formatMinor`. */
export type Minor = number

/* ------------------------------------------------------------------ wallet */

export type CouponStatus = "ACTIVE" | "EXPIRING" | "USED" | "EXPIRED" | "REVOKED"
export type DiscountKind = "PERCENT" | "FIXED"

export interface WalletCoupon {
  grant_id: string
  code: string
  discount_type: DiscountKind
  percent_bps: number | null
  fixed_minor: Minor | null
  currency_code: string | null
  min_spend_minor: Minor
  status: CouponStatus
  /** The campaign's real `ends_at`. Null means it does not expire. */
  expires_at: string | null
  /** Measured against `server_now` by the server, in its own query. */
  seconds_remaining: number | null
  source_type: string
  granted_at: string
  redeemed_at: string | null
}

export interface WalletResponse {
  /** uBid's clock. Every countdown on this page is anchored to it. */
  server_now: string
  active: WalletCoupon[]
  expiring: WalletCoupon[]
  used: WalletCoupon[]
  expired: WalletCoupon[]
  counts: { active: number; expiring: number; used: number; expired: number }
}

/* ---------------------------------------------------------------- missions */

export interface Mission {
  key: string
  title: string
  period: "DAY" | "ONCE"
  period_key: string
  target_count: number
  progress_count: number
  complete: boolean
  claimed: boolean
  /** The server's decision, not a hint. The button follows it. */
  claimable: boolean
  reward_minor: Minor
  currency_code: string
}

export interface DailyCap {
  day_key: string
  currency_code: string
  cap_minor: Minor
  claimed_minor: Minor
  remaining_minor: Minor
  configured_minor: Minor
}

export interface MissionsResponse {
  enabled: boolean
  server_now: string
  missions: Mission[]
  daily_cap: DailyCap | null
}

export interface MissionClaimOk {
  mission_key: string
  period_key: string
  granted: boolean
  already_claimed: boolean
  reward_minor: Minor
  currency_code: string
}

/* ------------------------------------------------------------------- wheel */

/**
 * `PublishedOdds` in lib/ubid-engagement/wheel.ts.
 *
 * ⚠️ NO AMOUNT. `oddsFor` publishes label, chance and type only, so nothing that
 * renders this table can rank prizes by worth — and `label` is free text, never
 * to be parsed for a number. A surface that wants to name one prize must pick it
 * by chance and say so (see WheelTeaser), not guess at value.
 */
export interface PublishedOdds {
  label: string
  /** Already a percentage, e.g. 12.5. Rendered, never recomputed. */
  chance_percent: number
  prize_type: "CREDIT" | "COUPON" | "NOTHING"
}

export interface WheelState {
  enabled: boolean
  server_now: string
  wheel_key: string
  /** The table the resolver itself rolls against. Shown before any spin. */
  odds: PublishedOdds[]
  /** False once this account has used its spin for the current period. */
  can_spin: boolean
  /**
   * Whether the reader is signed in. Reported by the route separately from
   * `can_spin` so the surface can say "sign in to spin" instead of telling a
   * first-time visitor there is nothing to spin.
   */
  signed_in: boolean
  /** The spin already taken this period, if there is one. */
  spin: SpinOutcome | null
}

/** `SpinResult` in lib/ubid-engagement/wheel.ts, flattened for display. */
export interface SpinOutcome {
  spin_id: string
  prize: {
    label: string
    prize_type: "CREDIT" | "COUPON" | "NOTHING"
    credit_minor: Minor | null
    currency_code: string | null
    promotion_code: string | null
  }
  /** True when the spin had already happened; the prize is the original one. */
  replayed: boolean
  credited_minor: Minor | null
}

/* ---------------------------------------------------------------- check-in */

/** `streakFor` + `CheckinResult` in lib/ubid-engagement/checkin.ts. */
export interface CheckinState {
  enabled: boolean
  server_now: string
  /** The PH calendar date the server considers "today". */
  day_key: string
  streak_day: number
  checked_in_today: boolean
  /** What checking in today would pay, decided by the server. */
  today_reward_minor: Minor
  currency_code: string
  /** Day 1..7 rewards, for the ladder. `STREAK_REWARDS_MINOR` minus day 0. */
  ladder_minor: Minor[]
}

export interface CheckinResult {
  streak_day: number
  reward_minor: Minor
  day_key: string
  already_checked_in: boolean
  currency_code: string
}

/* ----------------------------------------------------------------- results */

/**
 * What a fetcher resolves to.
 *
 * `unavailable` covers every reason a surface cannot be stood behind: the flag
 * is off, the route does not exist, the backend is unreachable, the answer did
 * not parse. They are one state on purpose — all four mean "show nothing and
 * say so", and distinguishing them for the buyer would be noise.
 */
export type Surface<T> =
  | { state: "ok"; data: T }
  | { state: "signed_out" }
  | { state: "unavailable"; reason: string }
