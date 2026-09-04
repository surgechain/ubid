import type { Decision, DecisionContext, Mandate } from "./types"

/**
 * The floor resolver. The engine NEVER reads `floor_amount` directly, so a
 * NET_MARGIN policy can be added later by implementing one more branch —
 * without touching the ladder, the authority model or the audit trail.
 *
 * NET_MARGIN is deliberately not implemented: there is no cost data on `offer`
 * and commission is currently 0%, so V1 cannot honestly claim to protect a
 * seller's margin. It protects a price the seller chose.
 */
export const floorFor = (m: Mandate, E: number): number => {
  if (m.policy_kind === "NET_MARGIN") {
    // Not implemented. Refusing to guess is the point: a floor invented from
    // absent cost data would be authority uBid was never granted.
    throw new Error("NET_MARGIN floors are not implemented")
  }
  const candidates: number[] = []
  if (m.floor_amount != null) candidates.push(Number(m.floor_amount))
  if (m.floor_percent != null) candidates.push((E * Number(m.floor_percent)) / 100)
  return candidates.length ? Math.max(...candidates) : E
}

export const acceptThresholdFor = (m: Mandate, E: number): number => {
  const floor = floorFor(m, E)
  const candidates: number[] = []
  if (m.accept_at_or_above != null) candidates.push(Number(m.accept_at_or_above))
  if (m.accept_percent != null) candidates.push((E * Number(m.accept_percent)) / 100)
  const threshold = candidates.length ? Math.max(...candidates) : floor
  // the threshold can never sit below the floor, whatever was configured
  return Math.max(threshold, floor)
}

/** Counters snap to a coarse grid so the ladder cannot be read as exact arithmetic. */
const quantise = (amount: number, E: number): number => {
  const step = Math.max(1, Math.round(E * 0.01))
  return Math.round(amount / step) * step
}

/**
 * The concession ladder.
 *
 * `C` is a function of (effective price, round, mandate) and NEVER of the
 * buyer's amount. A counter computed from the buyer's bid returns a function of
 * their input, and a handful of probes triangulates the seller's floor. Because
 * the ladder is buyer-independent, two buyers offering very different amounts
 * receive the SAME counter in the same round: probing reveals the ladder, which
 * is identical for everyone and only an upper bound on the floor.
 *
 * It converges to the accept threshold by the final round, so a negotiation
 * always ends somewhere the seller has already said yes to.
 */
const DECAY = [0.6, 0.3, 0.0]

export const counterFor = (m: Mandate, E: number, round: number): number => {
  const A = acceptThresholdFor(m, E)
  const decay = DECAY[Math.min(round, DECAY.length - 1)] ?? 0
  const raw = A + (E - A) * decay
  const quantised = quantise(raw, E)
  // never below the floor, never at or above the price the buyer can already pay
  return Math.min(Math.max(quantised, floorFor(m, E)), E - 1)
}

/**
 * The decision. A pure function: it reads nothing, writes nothing, and composes
 * no sentences. Deal Check turns the outcome into words; PriceProposal executes it.
 */
export const decide = (ctx: DecisionContext): Decision => {
  const { E, B, mandate: m, stock, liveEntitlements, round } = ctx

  // RULING 5: the effective price is a CEILING. An offer at or above what the
  // buyer can already pay is never an acceptance — that would charge them MORE
  // in response to asking for less.
  if (B >= E) {
    return { decision: "ALREADY_BETTER", amount: E, rule: "effective_price_ceiling" }
  }
  if (!m || m.authority_mode === "none") {
    return { decision: "ESCALATE", rule: "no_delegated_authority" }
  }
  if (m.status !== "active") {
    return { decision: "ESCALATE", rule: "mandate_paused" }
  }
  if (ctx.promotionActive && !m.bargain_during_promotion) {
    return { decision: "ALREADY_BETTER", amount: E, rule: "bargaining_paused_during_promotion" }
  }
  if (stock < m.min_stock_to_bargain) {
    return { decision: "DECLINE", rule: "insufficient_stock_to_bargain" }
  }
  if (liveEntitlements >= m.max_live_entitlements) {
    return { decision: "DECLINE", rule: "entitlement_cap_reached" }
  }
  if (round >= m.max_rounds) {
    return { decision: "DECLINE", rule: "max_rounds_reached" }
  }

  const floor = floorFor(m, E)
  const threshold = acceptThresholdFor(m, E)

  if (B >= threshold && m.authority_mode === "accept_and_counter") {
    return { decision: "ACCEPT", amount: B, rule: "accept_at_or_above" }
  }
  if (B >= floor) {
    return { decision: "COUNTER", amount: counterFor(m, E, round), rule: "counter_within_authority" }
  }
  if (m.counter_low_offers) {
    return { decision: "COUNTER", amount: counterFor(m, E, round), rule: "counter_below_floor_offer" }
  }
  return { decision: "DECLINE", rule: "below_floor" }
}
