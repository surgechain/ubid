/** Shared shapes for Phase 3 missions. */

import type { SqlRunner } from "../ubid-engagement/types"

export type { SqlRunner }

/** How often a mission can pay. See the migration for why 'ONCE' exists. */
export type MissionPeriod = "DAY" | "ONCE"

export interface MissionDefinition {
  key: string
  title: string
  /** How many real rows the server must count before this pays. */
  target_count: number
  reward_minor: number
  currency_code: string
  period: MissionPeriod
  sort_order: number
}

/**
 * A mission as the server sees it for one customer, right now.
 *
 * Every field is DERIVED at read time. `progress_count` is the result of a
 * count over real rows, never a stored tally and never anything the client
 * sent, so there is nothing here a storefront could move by lying.
 */
export interface MissionProgress extends MissionDefinition {
  /** The repeat of this mission the counts belong to: a PH date, or 'once'. */
  period_key: string
  progress_count: number
  complete: boolean
  /**
   * False when the count could not be established — a failed read, a missing
   * table. Treated as incomplete: a mission whose evidence cannot be read must
   * not pay, because "we could not check" and "they did it" are not the same.
   */
  measurable: boolean
  claimed: boolean
  /** Complete, unclaimed, and inside today's remaining cap. */
  claimable: boolean
}

export type ClaimRefusal =
  | "FEATURE_OFF"
  | "UNKNOWN_MISSION"
  | "INCOMPLETE"
  | "PROGRESS_UNAVAILABLE"
  | "DAILY_CAP_REACHED"

export interface ClaimResult {
  mission_key: string
  period_key: string
  day_key: string
  currency_code: string
  /** What was paid. 0 whenever nothing was. */
  reward_minor: number
  granted: boolean
  /** True when this period had already been claimed; nothing was paid again. */
  replayed: boolean
  refusal: ClaimRefusal | null
  progress_count: number
  target_count: number
  /** The ledger key this claim pays under, for support and reconciliation. */
  idempotency_key: string | null
  claim_id: string | null
}

export interface DailyCapState {
  day_key: string
  currency_code: string
  cap_minor: number
  claimed_minor: number
  remaining_minor: number
}
