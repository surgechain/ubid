import { configInt, flagFor } from "./flags"
import { scarcityFor } from "./scarcity"
import type { ScarcitySignal, SqlRunner } from "./types"

/**
 * What a surface is allowed to say about scarcity.
 *
 * The decision is made HERE, on the server, and the client only renders what
 * comes back. A client that received raw counts and decided for itself would be
 * a second place for the rules to live, and the one that drifts.
 */
export interface ScarcityBadges {
  /** "Only N left" — present only when real stock is known and at/under the threshold. */
  low_stock: number | null
  /** "N sold in the last 24h" — present only above the configured minimum. */
  sold_24h: number | null
  /** "N people have this in their cart" — same rule. */
  carts_now: number | null
}

const NONE: ScarcityBadges = { low_stock: null, sold_24h: null, carts_now: null }

export const badgesFrom = (
  signal: ScarcitySignal,
  opts: { lowStockEnabled: boolean; threshold: number; socialEnabled: boolean; minSold: number; minCarts: number }
): ScarcityBadges => {
  const badges: ScarcityBadges = { ...NONE }

  // 🔑 Unknown stock shows nothing. `null` is not 0, and "only 0 left" would be
  // both wrong and absurd on a page that is still selling the item.
  if (opts.lowStockEnabled && signal.stock !== null && signal.stock > 0 && signal.stock <= opts.threshold) {
    badges.low_stock = signal.stock
  }

  // A minimum, so the surface is never embarrassing — "1 sold this week" sells
  // nothing. This suppresses a true number; it never invents one.
  //
  // 🔑 null means the read failed and is suppressed like any unknown. The
  // minimum is also forced to at least 1: a configured minimum of 0 would make
  // `0 >= 0` true and publish "0 sold" for every product in the catalogue.
  if (opts.socialEnabled) {
    const minSold = Math.max(1, opts.minSold)
    const minCarts = Math.max(1, opts.minCarts)
    if (signal.sold_24h !== null && signal.sold_24h >= minSold) {
      badges.sold_24h = signal.sold_24h
    }
    if (signal.carts_now !== null && signal.carts_now >= minCarts) {
      badges.carts_now = signal.carts_now
    }
  }

  return badges
}

/** Resolve flags and real data, and return only what may be shown. */
export const scarcityBadgesFor = async (
  knex: SqlRunner,
  offer_id: string,
  variant_id: string,
  now: Date = new Date()
): Promise<ScarcityBadges> => {
  const [lowStock, social] = await Promise.all([
    flagFor(knex, "low_stock_badge"),
    flagFor(knex, "social_proof"),
  ])
  // Both off: do not even read. Flags off means no UI and no query.
  if (!lowStock.enabled && !social.enabled) return { ...NONE }

  const signal = await scarcityFor(knex, offer_id, variant_id, now)
  return badgesFrom(signal, {
    lowStockEnabled: lowStock.enabled,
    threshold: configInt(lowStock, "threshold", 5),
    socialEnabled: social.enabled,
    minSold: configInt(social, "min_sold_24h", 3),
    minCarts: configInt(social, "min_carts", 3),
  })
}
