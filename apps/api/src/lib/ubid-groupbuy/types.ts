/** Shared shapes for Phase 4 group buy / team purchase. */

import type { SqlRunner } from "../ubid-engagement/types"

export type { SqlRunner }

/**
 * The stored state machine. Four states, one way through them:
 *
 *     FORMING ──┬─▶ MET ──▶ SETTLED
 *               └─▶ FAILED        (terminal)
 *
 * FORMING  the window is open and buyers can join
 * MET      the window closed with at least `target_count` real members
 * FAILED   the window closed short; every member is owed their money back
 * SETTLED  a MET team whose orders and refund obligations are all resolved
 *
 * Nothing returns to FORMING, FAILED is the end of the line, and the database
 * refuses every transition that is not drawn above.
 */
export type TeamState = "FORMING" | "MET" | "FAILED" | "SETTLED"

/**
 * What a buyer is shown, which has one state more than the stored machine.
 *
 * `PENDING_CLOSE` is a team whose `ends_at` has genuinely passed but whose
 * outcome has not been recorded yet, because closing runs on a schedule rather
 * than at the instant of expiry. It is derived, never stored. The alternative —
 * showing FORMING with a countdown reading zero or, worse, a countdown that
 * flips to a fresh duration — is the exact dishonesty this feature is built to
 * avoid, so the gap gets its own honest name.
 */
export type PublicTeamState = TeamState | "PENDING_CLOSE"

export interface Tier {
  id: string
  team_id: string
  /** The headcount at which this price starts applying. */
  min_headcount: number
  unit_price_minor: number
}

export interface Team {
  id: string
  offer_id: string
  /** The price row a tier's discount claim is substantiated against. */
  price_id: string
  currency_code: string
  target_count: number
  starts_at: Date
  /** The stored instant the window ends. Never a duration. */
  ends_at: Date
  state: TeamState
  closed_at: Date | null
  /** The real join count at close. Null while forming. */
  final_headcount: number | null
  final_tier_id: string | null
  final_unit_price_minor: number | null
}

export interface Membership {
  id: string
  team_id: string
  customer_id: string
  /** The ceiling promised to this buyer when they joined. */
  quoted_minor: number
  /** 💰 What a provider actually took. Zero while payments are parked. */
  collected_minor: number
  payment_state: "UNCOLLECTED" | "AUTHORIZED" | "CAPTURED" | "REFUNDED"
  joined_at: Date
}

/** A tier as a buyer sees it, with a discount only if one can be backed. */
export interface TierView {
  min_headcount: number
  unit_price_minor: number
  /** True once the real headcount has reached this tier. */
  reached: boolean
  /**
   * Null whenever the substantiated-discount guard refuses the claim. A tier
   * price is a claim about a discount; one the guard will not back is shown as
   * a price with no percentage beside it, never as a percentage anyway.
   */
  discount_pct: number | null
  was_minor: number | null
}

export interface TeamView {
  team_id: string
  offer_id: string
  currency_code: string
  /** Derived; may be PENDING_CLOSE. */
  state: PublicTeamState
  /** The stored state, for anyone reconciling against the table. */
  stored_state: TeamState
  ends_at: string
  /** uBid's clock, so a storefront never counts down on the device's. */
  server_now: string
  target_count: number
  /**
   * ⛔ The real count of join rows. Never padded, never seeded, never floored.
   * Null means the count could not be read — show nothing, not a number.
   */
  headcount: number | null
  /** How many more are genuinely needed. Null when the headcount is unknown. */
  needed: number | null
  /** The price that applies at the headcount right now. */
  current_unit_price_minor: number | null
  /** The price that actually applied at close. Null while forming. */
  final_unit_price_minor: number | null
  final_headcount: number | null
  tiers: TierView[]
  /** Present only for the customer asking. */
  joined: boolean
  /** The ceiling this customer was quoted, if they are a member. */
  quoted_minor: number | null
}

export type JoinRefusal =
  | "FEATURE_OFF"
  | "UNKNOWN_TEAM"
  /** The window has ended. Not extendable, not restartable. */
  | "WINDOW_ENDED"
  | "NOT_STARTED"
  /** The team already has an outcome. */
  | "TEAM_CLOSED"
  | "NO_TIER_PRICE"

export interface JoinResult {
  team_id: string
  customer_id: string
  join_id: string | null
  /** True only when THIS call created the membership. */
  joined: boolean
  /** True when the customer was already a member; nothing was added. */
  already_member: boolean
  /** The real count after this call. */
  headcount: number | null
  needed: number | null
  quoted_minor: number | null
  refusal: JoinRefusal | null
}

export interface CloseResult {
  team_id: string
  state: Extract<TeamState, "MET" | "FAILED">
  /** The count at close. This, not the count at join, decided the price. */
  final_headcount: number
  target_count: number
  final_unit_price_minor: number | null
  final_tier_id: string | null
  closed_at: string
  /** How many refund obligations this close wrote. */
  obligations_written: number
}

export type ObligationReason = "TEAM_FAILED" | "TIER_IMPROVED"
export type ObligationState = "OWED" | "DISCHARGED" | "NOT_COLLECTABLE"

/**
 * 💰 What uBid owes a buyer after an outcome.
 *
 * The entitlement and the cash are separate fields on purpose. `amount_minor`
 * is what the buyer is owed in principle, re-derivable from the two prices
 * beside it; `collected_minor` is what is actually held for them, which is zero
 * everywhere while payments are parked; `payable_minor` is the lesser of the
 * two — what could be moved today. A refund path that conflated them would
 * either claim a refund had been made when no money ever moved, or lose the
 * record of what was owed.
 */
export interface RefundObligation {
  id: string
  team_id: string
  join_id: string
  customer_id: string
  currency_code: string
  reason: ObligationReason
  /** What the buyer was promised to pay. */
  quoted_minor: number
  /** What the outcome says they should pay. Zero when the team failed. */
  settled_price_minor: number
  /** quoted − settled. Always positive; a zero obligation is not recorded. */
  amount_minor: number
  collected_minor: number
  payable_minor: number
  state: ObligationState
  provider_refund_id: string | null
  discharged_at: Date | null
  created_at: Date
}
