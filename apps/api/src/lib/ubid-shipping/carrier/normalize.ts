/**
 * Carrier status vocabulary → the ONE uBid shipment lifecycle.
 *
 * Carriers do not agree on status words and never will. uBid state is never a
 * carrier string passed through; each adapter declares its own mapping and
 * anything unrecognised becomes UNKNOWN and raises for a human.
 *
 * 🔑 An unknown status must never be guessed into IN_TRANSIT or DELIVERED.
 * DELIVERED ends the buyer-protection clock and (once ruled) may start the
 * payout hold — inventing it from an unparsed string would release money on a
 * parcel nobody has confirmed arrived.
 */

import type { ShipmentState } from "../types"

export class UnknownCarrierStatus extends Error {
  readonly carrier: string
  readonly raw_status: string
  constructor(carrier: string, raw_status: string) {
    super(
      `${carrier} reported status "${raw_status}", which uBid does not recognise. ` +
        `Refusing to guess a shipment state.`
    )
    this.name = "UnknownCarrierStatus"
    this.carrier = carrier
    this.raw_status = raw_status
  }
}

export type StatusMap = Record<string, ShipmentState>

/**
 * Progression rank. Used to reject stale and out-of-order events: a carrier
 * that redelivers yesterday's "in transit" after today's "delivered" must not
 * walk the shipment backwards.
 */
const RANK: Record<ShipmentState, number> = {
  UNKNOWN: -1,
  DRAFT: 0,
  BOOKING: 1,
  BOOKED: 2,
  PICKED_UP: 3,
  IN_TRANSIT: 4,
  OUT_FOR_DELIVERY: 5,
  FAILED_DELIVERY: 5,
  RETURNING: 6,
  DELIVERED: 7,
  RETURNED: 7,
  CANCELLED: 7,
  LOST: 7,
}

const TERMINAL: ReadonlySet<ShipmentState> = new Set<ShipmentState>([
  "DELIVERED", "RETURNED", "CANCELLED", "LOST",
])

export function isTerminal(s: ShipmentState): boolean {
  return TERMINAL.has(s)
}

export function rankOf(s: ShipmentState): number {
  return RANK[s]
}

/** Map a raw carrier status, or raise. Case- and whitespace-insensitive. */
export function mapStatus(carrier: string, map: StatusMap, raw: string): ShipmentState {
  const key = String(raw ?? "").trim().toUpperCase()
  const hit = map[key]
  if (!hit) throw new UnknownCarrierStatus(carrier, raw)
  return hit
}

export interface TransitionDecision {
  apply: boolean
  next: ShipmentState
  reason: "applied" | "stale" | "terminal" | "duplicate"
}

/**
 * Decide whether an incoming state may be applied.
 *
 * The rules, and why each exists:
 *  - a terminal state is never left by a carrier event (a "delivered" parcel
 *    does not become "in transit" because a webhook arrived late);
 *  - a lower-ranked state is stale and ignored;
 *  - an equal-ranked state applies only if it genuinely happened later, which
 *    is how a second delivery attempt after a failure is allowed through.
 *
 * Ignoring is not failing: the event is still recorded, it simply does not
 * move state. Losing the record would make reconciliation blind.
 */
export function decideTransition(
  current: ShipmentState,
  incoming: ShipmentState,
  opts: { current_at?: Date | null; incoming_at?: Date | null } = {}
): TransitionDecision {
  if (incoming === "UNKNOWN") {
    return { apply: false, next: current, reason: "stale" }
  }
  if (isTerminal(current)) {
    return { apply: false, next: current, reason: "terminal" }
  }
  const cr = rankOf(current)
  const ir = rankOf(incoming)
  if (ir > cr) return { apply: true, next: incoming, reason: "applied" }
  if (ir < cr) return { apply: false, next: current, reason: "stale" }

  if (current === incoming) return { apply: false, next: current, reason: "duplicate" }
  const ct = opts.current_at?.getTime()
  const it = opts.incoming_at?.getTime()
  // No prior event time means nothing to be stale against — this is the first
  // carrier report at this stage, so it is new information, not a replay.
  if (ct === undefined || ct === null || Number.isNaN(ct)) {
    return { apply: true, next: incoming, reason: "applied" }
  }
  if (it !== undefined && !Number.isNaN(it) && it > ct) {
    return { apply: true, next: incoming, reason: "applied" }
  }
  // An event with no timestamp cannot be ordered against one that has a time,
  // so it is refused rather than allowed to reorder the stage on a guess.
  return { apply: false, next: current, reason: "stale" }
}
