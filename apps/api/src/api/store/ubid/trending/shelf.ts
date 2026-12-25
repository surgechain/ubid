/**
 * The shared handler behind `/store/ubid/trending` and its best-deals variant.
 *
 * Both routes are the same read with a different ranking key, so they are the
 * same function with a different `kind` — rather than two handlers that start
 * identical and drift. The route files are thin on purpose: all policy lives in
 * `lib/ubid-trending`, and the visibility rule and the discount rule live
 * further out still, in the one module that owns each.
 */

import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Logger } from "@medusajs/framework/types"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { bestDealsShelf } from "../../../../lib/ubid-trending/best-deals"
import { trendingShelf } from "../../../../lib/ubid-trending/trending"
import { emptyShelf, DEFAULT_WEIGHTS, WINDOW_HOURS } from "../../../../lib/ubid-trending/types"
import type { Shelf, ShelfKind, SqlRunner } from "../../../../lib/ubid-trending/types"

/** A request may always ask for fewer items; never for more than this. */
export const MAX_SHELF_LIMIT = 50

export const shelfKindFrom = (value: unknown): ShelfKind | null => {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  if (!raw || raw === "trending") {
    return "trending"
  }
  if (raw === "best_deals" || raw === "best-deals") {
    return "best_deals"
  }
  return null
}

const limitFrom = (value: unknown): number | undefined => {
  const raw = typeof value === "string" ? value.trim() : ""
  if (!raw) {
    return undefined
  }
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < 0) {
    return undefined
  }
  return Math.min(n, MAX_SHELF_LIMIT)
}

const currencyFrom = (value: unknown): string | undefined => {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  return /^[a-z]{3}$/.test(raw) ? raw : undefined
}

/**
 * GET a shelf.
 *
 * ⛔ THE DESIGN RULE, restated at the boundary: everything in `items` was
 * counted from real rows inside the window the response names. There is no
 * fallback shelf, no cached "popular" list and no pinned id on any path here. A
 * shelf that cannot be built comes back EMPTY with a reason — never filled from
 * something other than the data.
 *
 * 🔑 Every item carries the signal that ranked it: the real counts, the
 * published weights, and the score those two produce. A caller can recompute
 * the ranking and disagree with it, which is the only form of "trending" that
 * can be checked.
 */
export const respondWithShelf = async (
  req: MedusaRequest,
  res: MedusaResponse,
  fixed?: ShelfKind
) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const logger = req.scope.resolve<Logger>(ContainerRegistrationKeys.LOGGER)

  const kind = fixed ?? shelfKindFrom(req.query.shelf)
  if (!kind) {
    return res
      .status(400)
      .json({ message: "shelf must be 'trending' or 'best_deals'." })
  }

  const now = new Date()
  const limit = limitFrom(req.query.limit)
  const currency_code = currencyFrom(req.query.currency_code)

  let shelf: Shelf
  try {
    shelf =
      kind === "best_deals"
        ? await bestDealsShelf(knex, { now, limit, currency_code })
        : await trendingShelf(knex, { now, limit })
  } catch (e) {
    // Fail closed. An empty shelf is a true statement about a shelf we could
    // not build; a filled one would not be.
    logger.error(
      `[ubid-trending] ${kind} shelf could not be built: ${e instanceof Error ? e.message : String(e)}`
    )
    shelf = emptyShelf(
      kind,
      new Date(now.getTime() - WINDOW_HOURS * 3600_000),
      now,
      DEFAULT_WEIGHTS,
      "shelf unavailable"
    )
  }

  if (shelf.empty_reason) {
    logger.debug(`[ubid-trending] ${kind} shelf is empty: ${shelf.empty_reason}`)
  }

  res.json({
    // The surface caches and renders on uBid's clock, not the device's.
    server_now: now.toISOString(),
    ...shelf,
  })
}
