/**
 * Phase 3 · the "Best deals" shelf.
 *
 * Ranks by genuine, substantiated discount.
 *
 * ⛔ THE RULE THIS FILE IS BUILT AROUND: a discount counts only if C-12 backs
 * it. `displayPriceFor` (ubid-merchandising) resolves the effective price and
 * hands it to `substantiateDiscount` / `referencePriceFor` (ubid-price-history)
 * — the Omnibus lowest-price-in-30-days rule, BASELINE rows excluded. None of
 * that is reimplemented here, and this module has no other way to produce a
 * percentage: an offer is admitted if and only if substantiation returned one.
 *
 * ⛔ An unsubstantiated discount does not rank AT ALL. It is not ranked last,
 * not shown without a percentage, not shown with a vaguer badge. It is absent,
 * and the reason is logged on the shelf rather than softened into copy.
 */

import { configInt, flagFor } from "../ubid-engagement/flags"
import { displayPriceFor } from "../ubid-merchandising"
import { REFERENCE_WINDOW_DAYS } from "../ubid-price-history"

import { offersForRefs } from "./activity"
import {
  DEFAULT_LIMIT,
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
import {
  DEFAULT_CANDIDATE_CAP,
  realActivity,
  visibleAmong,
  weightsFromFlag,
} from "./trending"
import type { Candidate, ShelfOptions } from "./trending"

/** The flag that gates the best-deals shelf, separate from trending's. */
export const BEST_DEALS_FLAG = "best_deals_shelf"

/** The currency a shelf prices in when its flag does not say otherwise. */
export const DEFAULT_CURRENCY = "php"

/**
 * Offers whose price has actually MOVED inside the reference window.
 *
 * A narrowing, never a claim. It exists so the shelf substantiates tens of
 * offers rather than the whole catalogue, and it is deliberately looser than
 * the real rule: it accepts any observed change, in either direction, and lets
 * `substantiateDiscount` throw out everything that is not a real reduction from
 * a real reference price. BASELINE rows are excluded here as well, for the same
 * reason they are excluded there — a baseline is where recording began, not a
 * price anyone was offered.
 */
export const offersWithObservedPriceChange = async (
  knex: SqlRunner,
  since: Date,
  cap: number
): Promise<string[]> => {
  const { rows } = await knex.raw(
    `SELECT DISTINCT pr.value AS offer_id
       FROM ubid_price_history h
       JOIN price p ON p.id = h.price_id AND p.deleted_at IS NULL
       JOIN price_rule pr ON pr.price_id = p.id
                         AND pr.attribute = 'offer_id'
                         AND pr.deleted_at IS NULL
      WHERE h.change_type <> 'BASELINE'
        AND h.amount_minor IS NOT NULL
        AND h.observed_at >= :since
      ORDER BY 1 ASC
      LIMIT :cap`,
    { since, cap }
  )
  return rows.map((r) => String(r.offer_id))
}

const noActivity = (weights: TrendingWeights): TrendingSignal => ({
  views_24h: 0,
  adds_to_cart_24h: 0,
  units_sold_24h: 0,
  orders_24h: 0,
  grain: "offer",
  weights,
  score: 0,
})

/**
 * A total order again, keyed on the discount this time.
 *
 * Ties fall through to real activity and then to the offer id. Nothing random
 * takes part, so two reads of the same rows give the same shelf.
 */
export const compareDeals = (a: ShelfItem, b: ShelfItem): number =>
  (b.discount?.discount_pct ?? 0) - (a.discount?.discount_pct ?? 0) ||
  b.signal.score - a.signal.score ||
  (a.offer_id < b.offer_id ? -1 : a.offer_id > b.offer_id ? 1 : 0)

export const bestDealsShelf = async (
  knex: SqlRunner,
  opts: ShelfOptions & { currency_code?: string } = {}
): Promise<Shelf> => {
  const until = opts.now ?? new Date()
  const since = new Date(until.getTime() - WINDOW_HOURS * 3600_000)

  const flag = await flagFor(knex, BEST_DEALS_FLAG)
  const weights = weightsFromFlag(flag)

  if (!flag.enabled) {
    return emptyShelf("best_deals", since, until, weights, "flag off")
  }

  // The flag's `limit` is the CEILING. A caller may ask for fewer; it cannot
  // raise an operator's bound, and it is a ceiling rather than a target — see
  // the migration.
  const configured = configInt(flag, "limit", DEFAULT_LIMIT)
  const limit = Math.max(0, Math.min(configured, opts.limit ?? configured))
  const cap = configInt(flag, "candidate_cap", DEFAULT_CANDIDATE_CAP)
  const window_days = configInt(
    flag,
    "reference_window_days",
    REFERENCE_WINDOW_DAYS
  )
  // Caller first, then the operator's flag, then the published default. A
  // storefront asking for a currency is asking a real question; the flag is the
  // answer for everyone who does not.
  const configured_currency =
    typeof flag.config.currency_code === "string"
      ? flag.config.currency_code
      : DEFAULT_CURRENCY
  const currency_code = (opts.currency_code ?? configured_currency).toLowerCase()

  const reference_since = new Date(until.getTime() - window_days * 86400_000)

  let moved: string[]
  let activity: Candidate[]
  try {
    ;[moved, activity] = await Promise.all([
      offersWithObservedPriceChange(knex, reference_since, cap),
      // The activity signal is carried for auditability, not used as a gate: a
      // real discount on a quiet offer is still a real discount.
      realActivity(knex, { since, until, weights, cap }),
    ])
  } catch {
    return emptyShelf("best_deals", since, until, weights, "prices unreadable")
  }

  const signals = new Map<string, TrendingSignal>(
    activity.map((c) => [c.offer_id, c.signal])
  )
  const candidateIds = Array.from(
    new Set([...moved, ...activity.map((c) => c.offer_id)])
  )
  if (!candidateIds.length) {
    return emptyShelf(
      "best_deals",
      since,
      until,
      weights,
      "no observed price change and no activity in the window"
    )
  }

  // 🔑 The same visibility predicate as the trending shelf and the prices and
  // scarcity routes, drawn from `ubid-merchandising/visible-offers.ts`. A
  // suspended or vacation-closed seller's discount is exactly as unspeakable
  // here as their price.
  let visible: Set<string>
  let identities: Awaited<ReturnType<typeof offersForRefs>>
  try {
    visible = await visibleAmong(knex, candidateIds)
    identities = await offersForRefs(
      knex,
      { offers: Array.from(visible), products: [], variants: [] },
      cap
    )
  } catch {
    return emptyShelf("best_deals", since, until, weights, "offers unreadable")
  }

  const items: ShelfItem[] = []
  let refused = 0
  for (const identity of identities) {
    if (!visible.has(identity.offer_id)) {
      continue
    }
    let display: Awaited<ReturnType<typeof displayPriceFor>> = null
    try {
      display = await displayPriceFor(knex, identity.offer_id, currency_code, {
        at: until,
        window_days,
      })
    } catch {
      // Fail closed: an offer whose price we could not resolve is not a deal
      // we may advertise.
      display = null
    }
    // ⛔ The refusal IS the feature. No `was_minor` and no `discount_pct` means
    // C-12 would not back a claim, so the offer does not appear — with or
    // without a percentage.
    if (
      !display ||
      display.was_minor === undefined ||
      display.discount_pct === undefined ||
      display.discount_pct <= 0
    ) {
      refused++
      continue
    }
    items.push({
      offer_id: identity.offer_id,
      product_id: identity.product_id,
      variant_id: identity.variant_id,
      signal: signals.get(identity.offer_id) ?? noActivity(weights),
      discount: {
        was_minor: display.was_minor,
        now_minor: display.now_minor,
        discount_pct: display.discount_pct,
        currency_code,
      },
    })
  }

  if (!items.length) {
    // ⛔ Every candidate was refused. The shelf is empty and says why; it is
    // never topped up with the offers whose discounts could not be backed.
    return emptyShelf(
      "best_deals",
      since,
      until,
      weights,
      `no substantiated discount (${refused} candidate(s) refused)`
    )
  }

  const ranked = items.sort(compareDeals)
  const shown = ranked.slice(0, limit)
  return {
    kind: "best_deals",
    window_start: since.toISOString(),
    window_end: until.toISOString(),
    weights,
    items: shown,
    truncated: ranked.length > shown.length,
    ...(shown.length ? {} : { empty_reason: "limit is zero" }),
  }
}
