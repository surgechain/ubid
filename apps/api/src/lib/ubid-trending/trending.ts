/**
 * Phase 3 · the "Trending" shelf.
 *
 * Ranks offers a buyer can actually buy by what really happened in the last 24
 * hours: PRODUCT_VIEW and ADD_TO_CART rows in `ubid_engagement_event`, and
 * units on real orders.
 *
 * ⛔ THE DESIGN RULE: real data only.
 *   * No seeded popularity. The candidate set is whatever the two reads return.
 *   * No pinning. There is no path by which an id is placed on the shelf.
 *   * No jitter. The comparator is a total order over integers, so the same
 *     rows always produce the same shelf.
 *   * No padding. Nothing tops the shelf up to a target length, and no bar is
 *     lowered until something qualifies. Too little activity means FEWER items
 *     or none, and an empty shelf is the honest state of a quiet catalogue.
 *
 * 🔑 The ranking signal is returned with every item (`TrendingSignal`), weights
 * included, so the caller can recompute the score and disagree with it.
 */

import { configInt, flagFor } from "../ubid-engagement/flags"
import {
  MAX_OFFERS,
  visibleOfferIdsByIds,
} from "../ubid-merchandising/visible-offers"

import { eventCountsSince, offersForRefs, salesSince } from "./activity"
import type { OfferIdentity } from "./activity"
import {
  DEFAULT_LIMIT,
  DEFAULT_WEIGHTS,
  WINDOW_HOURS,
  emptyShelf,
} from "./types"
import type {
  Shelf,
  ShelfItem,
  SqlRunner,
  TrendingSignal,
  TrendingWeights,
} from "./types"

/** The flag that gates the trending shelf. */
export const TRENDING_FLAG = "trending_shelf"

/** Hard ceiling on how many offers one ranking pass will consider. */
export const DEFAULT_CANDIDATE_CAP = 500

export interface ActivityCounts {
  views_24h: number
  adds_to_cart_24h: number
  units_sold_24h: number
}

/**
 * The score, as a pure function of counts and published weights.
 *
 * Integer arithmetic end to end: the caller holding the same counts and the
 * same weights arrives at the same number, which is what makes the ranking
 * auditable rather than asserted.
 */
export const scoreFrom = (
  counts: ActivityCounts,
  weights: TrendingWeights
): number =>
  counts.views_24h * weights.view +
  counts.adds_to_cart_24h * weights.add_to_cart +
  counts.units_sold_24h * weights.unit_sold

/**
 * A total order, so a shelf is reproducible.
 *
 * Ties fall through to the offer id rather than to anything random. A random
 * tiebreak would reshuffle a shelf between two reads of identical data, which
 * is indistinguishable from a shelf that was never grounded in the data.
 */
export const compareItems = (a: ShelfItem, b: ShelfItem): number =>
  b.signal.score - a.signal.score ||
  b.signal.units_sold_24h - a.signal.units_sold_24h ||
  b.signal.adds_to_cart_24h - a.signal.adds_to_cart_24h ||
  b.signal.views_24h - a.signal.views_24h ||
  (a.offer_id < b.offer_id ? -1 : a.offer_id > b.offer_id ? 1 : 0)

interface Draft extends OfferIdentity {
  views: number
  adds: number
  units: number
  orders: number
  grains: Set<"offer" | "product">
}

const grainOf = (grains: Set<"offer" | "product">): TrendingSignal["grain"] =>
  grains.size > 1 ? "mixed" : grains.has("product") ? "product" : "offer"

/**
 * Apply the one visibility predicate, in chunks.
 *
 * 🔑 `visibleOfferIdsByIds` answers at most `MAX_OFFERS` ids — that cap exists
 * because the prices and scarcity routes refuse larger requests outright. A
 * ranking pass legitimately holds more candidates than that, and handing it the
 * whole list would silently keep only the 50 lowest ids, which is a ranking
 * decided by id. So the list is chunked and the SAME predicate is asked about
 * every chunk. Writing a second predicate here with a bigger limit was the
 * other option and is the wrong one: a suspended seller hidden by one query and
 * not another is not hidden.
 */
export const visibleAmong = async (
  knex: SqlRunner,
  offer_ids: string[]
): Promise<Set<string>> => {
  const visible = new Set<string>()
  for (let i = 0; i < offer_ids.length; i += MAX_OFFERS) {
    const chunk = offer_ids.slice(i, i + MAX_OFFERS)
    for (const id of await visibleOfferIdsByIds(knex, chunk)) {
      visible.add(id)
    }
  }
  return visible
}

export interface Candidate extends OfferIdentity {
  signal: TrendingSignal
}

/**
 * Everything that really happened in the window, per visible offer.
 *
 * Returned unranked and unlimited (up to `cap`) so both shelves can share one
 * honest candidate set: trending orders it by score, best-deals re-orders the
 * substantiated ones by discount.
 */
export const realActivity = async (
  knex: SqlRunner,
  args: {
    since: Date
    until: Date
    weights: TrendingWeights
    cap: number
  }
): Promise<Candidate[]> => {
  const [events, sales] = await Promise.all([
    eventCountsSince(knex, args.since, args.until, args.cap),
    salesSince(knex, args.since, args.until, args.cap),
  ])
  if (!events.length && !sales.length) {
    return []
  }

  const refs = {
    offers: Array.from(
      new Set([
        ...events.filter((e) => e.ref_type === "offer").map((e) => e.ref_id),
        ...sales.map((s) => s.offer_id),
      ])
    ),
    products: Array.from(
      new Set(events.filter((e) => e.ref_type === "product").map((e) => e.ref_id))
    ),
    variants: Array.from(
      new Set(events.filter((e) => e.ref_type === "variant").map((e) => e.ref_id))
    ),
  }

  const identities = await offersForRefs(knex, refs, args.cap)
  if (!identities.length) {
    return []
  }

  // 🔑 The visibility gate runs BEFORE any counting work, and an offer that
  // does not survive it is absent — not zeroed, not demoted. A suspended or
  // vacation-closed seller's offer has no place on this shelf at all.
  const visible = await visibleAmong(
    knex,
    identities.map((i) => i.offer_id)
  )

  const drafts = new Map<string, Draft>()
  for (const identity of identities) {
    if (!visible.has(identity.offer_id)) {
      continue
    }
    drafts.set(identity.offer_id, {
      ...identity,
      views: 0,
      adds: 0,
      units: 0,
      orders: 0,
      grains: new Set(),
    })
  }

  const byProduct = new Map<string, Draft[]>()
  const byVariant = new Map<string, Draft[]>()
  for (const draft of drafts.values()) {
    if (draft.product_id) {
      const list = byProduct.get(draft.product_id) ?? []
      list.push(draft)
      byProduct.set(draft.product_id, list)
    }
    if (draft.variant_id) {
      const list = byVariant.get(draft.variant_id) ?? []
      list.push(draft)
      byVariant.set(draft.variant_id, list)
    }
  }

  for (const event of events) {
    // A product- or variant-grain event is attributed to each offer of that
    // product. Those offers share one real count; the counts are never summed
    // across offers into a larger total, and `grain` records whose number it is.
    const targets: Draft[] =
      event.ref_type === "offer"
        ? [drafts.get(event.ref_id)].filter((d): d is Draft => Boolean(d))
        : event.ref_type === "product"
          ? (byProduct.get(event.ref_id) ?? [])
          : (byVariant.get(event.ref_id) ?? [])
    for (const draft of targets) {
      draft.views += event.views
      draft.adds += event.adds
      if (event.views || event.adds) {
        draft.grains.add(event.ref_type === "offer" ? "offer" : "product")
      }
    }
  }

  for (const sale of sales) {
    const draft = drafts.get(sale.offer_id)
    if (!draft) {
      continue
    }
    draft.units += sale.units
    draft.orders += sale.orders
    draft.grains.add("offer")
  }

  const candidates: Candidate[] = []
  for (const draft of drafts.values()) {
    const counts: ActivityCounts = {
      views_24h: draft.views,
      adds_to_cart_24h: draft.adds,
      units_sold_24h: draft.units,
    }
    const score = scoreFrom(counts, args.weights)
    // ⛔ Zero real activity never ranks. An offer reached here only because
    // something else about its product moved; it is dropped rather than shown
    // with an empty signal to help fill a row.
    if (score <= 0) {
      continue
    }
    candidates.push({
      offer_id: draft.offer_id,
      product_id: draft.product_id,
      variant_id: draft.variant_id,
      signal: {
        ...counts,
        orders_24h: draft.orders,
        grain: grainOf(draft.grains),
        weights: args.weights,
        score,
      },
    })
  }
  return candidates
}

export interface ShelfOptions {
  now?: Date
  limit?: number
}

/** The weights a shelf runs with, resolved from its own flag's config. */
export const weightsFromFlag = (flag: {
  key: string
  enabled: boolean
  config: Record<string, unknown>
}): TrendingWeights => ({
  view: configInt(flag, "weight_view", DEFAULT_WEIGHTS.view),
  add_to_cart: configInt(flag, "weight_add_to_cart", DEFAULT_WEIGHTS.add_to_cart),
  unit_sold: configInt(flag, "weight_unit_sold", DEFAULT_WEIGHTS.unit_sold),
})

/**
 * The trending shelf.
 *
 * Fails closed at every step: a flag that cannot be read is off, and a read
 * that throws yields an empty shelf. Every one of those answers is "show
 * nothing" — never a filled shelf built from something other than the data.
 */
export const trendingShelf = async (
  knex: SqlRunner,
  opts: ShelfOptions = {}
): Promise<Shelf> => {
  const until = opts.now ?? new Date()
  const since = new Date(until.getTime() - WINDOW_HOURS * 3600_000)

  const flag = await flagFor(knex, TRENDING_FLAG)
  const weights = weightsFromFlag(flag)

  // Flag off means no shelf AND no query: the gate is read before any event,
  // order or offer table is touched.
  if (!flag.enabled) {
    return emptyShelf("trending", since, until, weights, "flag off")
  }

  // The flag's `limit` is the CEILING. A caller may ask for fewer; it cannot
  // raise an operator's bound, and it is a ceiling rather than a target — see
  // the migration.
  const configured = configInt(flag, "limit", DEFAULT_LIMIT)
  const limit = Math.max(0, Math.min(configured, opts.limit ?? configured))
  const cap = configInt(flag, "candidate_cap", DEFAULT_CANDIDATE_CAP)

  let candidates: Candidate[]
  try {
    candidates = await realActivity(knex, { since, until, weights, cap })
  } catch {
    return emptyShelf("trending", since, until, weights, "activity unreadable")
  }

  if (!candidates.length) {
    // ⛔ The honest empty shelf. Nothing is substituted for it.
    return emptyShelf(
      "trending",
      since,
      until,
      weights,
      "no real activity in the window"
    )
  }

  const ranked = candidates.sort(compareItems)
  const items = ranked.slice(0, limit)
  return {
    kind: "trending",
    window_start: since.toISOString(),
    window_end: until.toISOString(),
    weights,
    items,
    // Says so only when real items were actually dropped to fit.
    truncated: ranked.length > items.length,
    ...(items.length ? {} : { empty_reason: "limit is zero" }),
  }
}
