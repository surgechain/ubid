/**
 * Tier pricing, and the discount claim a tier price makes.
 *
 * Two separate things live here and it matters that they stay separate:
 *
 *   1. WHICH tier applies at a headcount. Pure, deterministic, and the same
 *      function whether the headcount is the live one or the one at close.
 *   2. WHETHER a percentage may be shown beside that price. That question is
 *      not answered here at all — it is handed to the substantiated-discount
 *      guard in `ubid-price-history`, which is the only thing in the codebase
 *      allowed to answer it. A tier price is a claim about a discount, and a
 *      second implementation of the rule would be a second answer to it.
 */

import {
  REFERENCE_WINDOW_DAYS,
  UnsubstantiatedClaim,
  substantiateDiscount,
} from "../ubid-price-history"

import { GroupBuyRejected } from "./errors"
import type { SqlRunner, Tier } from "./types"

/**
 * The tier in force at a given headcount: the highest `min_headcount` at or
 * below it.
 *
 * Returns null when no tier reaches down that far — a headcount of zero on a
 * table that starts at one, say. Null means "no price", and a caller must show
 * nothing rather than falling back to some other tier. The schema requires a
 * tier at headcount 1, so this is null only for an empty team.
 */
export const tierAtHeadcount = (tiers: Tier[], headcount: number): Tier | null => {
  if (!Number.isInteger(headcount) || headcount < 0) {
    throw new GroupBuyRejected(`a headcount must be a non-negative integer, got ${String(headcount)}`)
  }
  let best: Tier | null = null
  for (const t of tiers) {
    if (t.min_headcount <= headcount && (best === null || t.min_headcount > best.min_headcount)) {
      best = t
    }
  }
  return best
}

/**
 * The same rule the deferred constraint trigger enforces, available to code
 * that wants to refuse a bad tier table before trying to store it.
 *
 * It is a mirror, not the enforcement: the database is the enforcement, because
 * a check that lives only here is a check the next write path skips.
 */
export const assertTiersFall = (tiers: Tier[], target_count: number): void => {
  if (tiers.length === 0) {
    throw new GroupBuyRejected("a group buy needs at least one tier price")
  }
  const sorted = [...tiers].sort((a, b) => a.min_headcount - b.min_headcount)
  if (sorted[0].min_headcount !== 1) {
    throw new GroupBuyRejected("a group buy needs a tier at headcount 1, or some headcounts have no price")
  }
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].unit_price_minor >= sorted[i - 1].unit_price_minor) {
      throw new GroupBuyRejected(
        `tier at ${sorted[i].min_headcount} does not fall below the tier at ${sorted[i - 1].min_headcount}; the price must drop as the team fills`
      )
    }
  }
  if (!sorted.some((t) => t.min_headcount > 1 && t.min_headcount <= target_count)) {
    throw new GroupBuyRejected(
      `reaching the target of ${target_count} costs the same as buying alone; that is a countdown with no discount behind it`
    )
  }
}

export interface TierClaim {
  discount_pct: number | null
  was_minor: number | null
}

/** Nothing shown. The shape a refused claim returns, so callers cannot forget. */
const NO_CLAIM: TierClaim = { discount_pct: null, was_minor: null }

/**
 * ⛔ The guard call. A tier price gets a percentage only if the recorded price
 * history backs it.
 *
 * Everything that is not a substantiated discount — no history, only a
 * BASELINE row, no observed price above this one, a drop too small to round to
 * a percent — comes back as no claim, and the surface then shows the price with
 * nothing beside it.
 *
 * An unexpected failure is also no claim. "We could not check" and "there is a
 * discount" are not the same sentence, and this module fails closed like the
 * rest of the engagement engine.
 */
export const tierDiscountClaim = async (
  knex: SqlRunner,
  price_id: string,
  unit_price_minor: number,
  now: Date = new Date()
): Promise<TierClaim> => {
  const window_start = new Date(now.getTime() - REFERENCE_WINDOW_DAYS * 86400_000)
  try {
    const s = await substantiateDiscount(knex, price_id, unit_price_minor, window_start)
    return { discount_pct: s.discount_pct, was_minor: s.was_minor }
  } catch (e) {
    if (e instanceof UnsubstantiatedClaim) return NO_CLAIM
    return NO_CLAIM
  }
}
