import type { SqlRunner } from "../ubid-engagement/types"

export type { SqlRunner }

/**
 * Phase 5 measurement — the shared vocabulary.
 *
 * ⛔ THE ONE RULE THIS MODULE EXISTS FOR: a number is either a real count or it
 * is not a number. There is no third option where "we could not see it" is
 * rendered as 0.
 *
 * Three states, and they are not interchangeable:
 *
 *   * MEASURED     — a real count of real rows. 0 here means zero happened.
 *   * UNMEASURABLE — the stage cannot be observed from this database at all,
 *                    with a `reason` saying why. `count` is null.
 *   * READ_FAILED  — the query threw. `count` is null, following the same rule
 *                    `soldSince` had to be corrected to: a failed read is not
 *                    "nobody did it".
 *
 * A caller that renders `count` without reading `state` will render blanks, not
 * wrong numbers, which is the failure mode this ordering was chosen for.
 */
export type MeasurementState = "MEASURED" | "UNMEASURABLE" | "READ_FAILED"

export type FunnelStageKey =
  /** Distinct `session_ref` values in `ubid_engagement_event`. */
  | "SESSION"
  | "PRODUCT_VIEW"
  | "ADD_TO_CART"
  /** Real `cart_line_item` rows created in the window — the cart's own record. */
  | "CART_LINE_ADDED"
  /** Real carts that reached a payment collection. */
  | "CHECKOUT_STARTED"
  /** Real, live, non-draft orders. */
  | "ORDER_PLACED"
  /** Units on those orders, summed from `order_item.quantity`. */
  | "ORDER_UNITS"

export const FUNNEL_STAGES: readonly FunnelStageKey[] = [
  "SESSION",
  "PRODUCT_VIEW",
  "ADD_TO_CART",
  "CART_LINE_ADDED",
  "CHECKOUT_STARTED",
  "ORDER_PLACED",
  "ORDER_UNITS",
] as const

export interface StageCount {
  stage: FunnelStageKey
  /**
   * A real count, or null. NEVER a placeholder: null is only ever "unknown",
   * and 0 is only ever "it really happened zero times".
   */
  count: number | null
  state: MeasurementState
  /** Present only when UNMEASURABLE. A sentence an operator can act on. */
  reason?: string
  /** The tables the count came from, so a number can be checked by hand. */
  source: string
}

/** A real count. 0 is a legitimate value here and means zero. */
export const measured = (
  stage: FunnelStageKey,
  count: number,
  source: string
): StageCount => ({ stage, count, state: "MEASURED", source })

/** The stage cannot be seen from this database. The reason is not optional. */
export const unmeasurable = (
  stage: FunnelStageKey,
  reason: string,
  source: string
): StageCount => ({ stage, count: null, state: "UNMEASURABLE", reason, source })

/** The query threw. Null, never 0 — see `soldSince`, which learnt this twice. */
export const readFailed = (
  stage: FunnelStageKey,
  source: string
): StageCount => ({
  stage,
  count: null,
  state: "READ_FAILED",
  reason: "the read failed; this is not a count of zero",
  source,
})

/**
 * The invariant every StageCount must hold, exported so the tests can assert it
 * over whole reports rather than field by field.
 */
export const stageIsCoherent = (s: StageCount): boolean =>
  s.state === "MEASURED"
    ? typeof s.count === "number" && Number.isFinite(s.count) && s.count >= 0
    : s.count === null && typeof s.reason === "string" && s.reason.length > 0

/** The group a row was counted under when a funnel is split. */
export const ALL_GROUP = "ALL"
/** A row with no customer id at all: an anonymous visitor or a guest checkout. */
export const UNATTRIBUTED_GROUP = "UNATTRIBUTED"
/** A real customer who holds no assignment for the experiment being split by. */
export const UNASSIGNED_GROUP = "UNASSIGNED"

export interface FunnelGroup {
  group: string
  stages: StageCount[]
}

export interface FlagWindow {
  key: string
  state: MeasurementState
  /** The value that held for the WHOLE window, when one did. */
  enabled: boolean | null
  config: Record<string, unknown> | null
  reason?: string
}

export interface FunnelReport {
  window: { since: string; until: string }
  /** What the flag was set to across the window, or why that is unknowable. */
  flag: FlagWindow | null
  experiment: { key: string; variants: string[] } | null
  /** Every row in the window, ungrouped. Always present. */
  total: StageCount[]
  /** Per-variant breakdown. Empty unless an experiment was asked for. */
  groups: FunnelGroup[]
}

/**
 * An integer ratio. Deliberately NOT a float.
 *
 * Reward cost is centavos per order and it will be read next to a budget, so it
 * stays in integers end to end: a quotient and the remainder it left behind.
 * `12.5 centavos` averaged across 8 orders is a number nobody can reconcile
 * against the ledger, and the ledger is the thing that has to balance.
 */
export interface IntegerRatio {
  numerator_minor: number
  denominator: number
  /** floor(numerator / denominator). Null when the denominator is 0. */
  quotient_minor: number | null
  /** What the division could not divide. Null when the denominator is 0. */
  remainder_minor: number | null
  state: "MEASURED" | "ZERO_DENOMINATOR" | "READ_FAILED"
  reason?: string
}
