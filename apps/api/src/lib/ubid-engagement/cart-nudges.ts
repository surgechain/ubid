/**
 * Phase 1 · cart nudges.
 *
 * What is TRUE about the things already in a buyer's cart, and worth saying
 * right now. Two nudges, both read from real rows:
 *
 *   price changed  — the price this line sits at is no longer the price uBid
 *                    would charge for it today.
 *   low stock      — real remaining stock for the line is at or under the
 *                    configured threshold.
 *
 * ⛔ THE DESIGN RULE: there is no viewer count here, no "3 people are looking
 * at this", no "selling fast", and no floor or padding on any number. Every
 * figure returned is read at request time from `cart_line_item`, `price`,
 * `price_list`, `inventory_level` or `ubid_price_history`.
 *
 * 🔑 A price DROP is a discount claim, so it is not this module's to make. The
 * cart decides only whether there is anything to ask about — the line sits
 * above today's effective price — and the claim itself is produced by
 * `displayPriceFor`, which resolves the offer's base price row and puts it
 * through `substantiateDiscount` → `referencePriceFor`. That is where a
 * BASELINE is refused as a "was" and where the reference is the LOWEST prior
 * observed price above the current one. When the guard refuses, the nudge is
 * not softened or reworded: it is not emitted, and the `was` the buyer never
 * sees is the guard's number, never the cart's.
 *
 * 🔑 Fail closed everywhere. A failed read, an unlinked line, an unknown stock
 * level or an unresolvable price produces NO nudge, never a guessed one.
 */

import { displayPriceFor, effectivePriceFor } from "../ubid-merchandising"
import { configInt, flagFor } from "./flags"
import { stockForOffer } from "./scarcity"
import type { SqlRunner } from "./types"

interface CartNudgeSubject {
  line_item_id: string
  offer_id: string
  variant_id: string | null
  title: string
  quantity: number
}

/** "This went up after you added it." No discount is being claimed. */
export interface PriceIncreasedNudge extends CartNudgeSubject {
  kind: "price_increased"
  currency_code: string
  /** The price uBid quoted this line, corroborated by recorded history. */
  was_minor: number
  now_minor: number
}

/** "This is cheaper than when you added it" — the guard's claim, not ours. */
export interface PriceDroppedNudge extends CartNudgeSubject {
  kind: "price_dropped"
  currency_code: string
  /** From `substantiateDiscount`. Never the cart line's own number. */
  was_minor: number
  now_minor: number
  discount_pct: number
}

export interface LowStockNudge extends CartNudgeSubject {
  kind: "low_stock"
  /** Real sellable stock. Only ever a known, positive number. */
  remaining: number
}

export type CartNudge = PriceIncreasedNudge | PriceDroppedNudge | LowStockNudge

interface CartLine {
  line_item_id: string
  offer_id: string | null
  variant_id: string | null
  title: string
  quantity: number
  unit_price_minor: number | null
  is_tax_inclusive: boolean
  created_at: Date
  currency_code: string
}

const asDate = (value: unknown): Date | null => {
  if (value instanceof Date) return value
  if (typeof value === "string" || typeof value === "number") {
    const d = new Date(value)
    return Number.isNaN(d.getTime()) ? null : d
  }
  return null
}

const asIntOrNull = (value: unknown): number | null => {
  if (value === null || value === undefined) return null
  const n = Number(value)
  return Number.isSafeInteger(n) ? n : null
}

/**
 * The lines of one live cart, with the price each is sitting at.
 *
 * A cart that is completed is an order, and an order is not nudged. A line with
 * no offer link cannot be priced or counted, so it is carried with a null
 * `offer_id` and dropped below rather than guessed at.
 */
export const cartLinesFor = async (
  knex: SqlRunner,
  cart_id: string
): Promise<CartLine[]> => {
  if (!cart_id) return []
  try {
    const { rows } = await knex.raw(
      `SELECT cli.id AS line_item_id, cli.title, cli.quantity, cli.variant_id,
              cli.is_tax_inclusive, cli.created_at,
              round(cli.unit_price * 100)::bigint AS unit_price_minor,
              c.currency_code, link.offer_id
         FROM cart_line_item cli
         JOIN cart c ON c.id = cli.cart_id AND c.deleted_at IS NULL
                    AND c.completed_at IS NULL
         LEFT JOIN cart_line_item_offer_offer link
                ON link.line_item_id = cli.id AND link.deleted_at IS NULL
        WHERE cli.cart_id = :cart AND cli.deleted_at IS NULL
        ORDER BY cli.created_at ASC, cli.id ASC`,
      { cart: cart_id }
    )
    return rows.flatMap((r) => {
      const created_at = asDate(r.created_at)
      const currency_code = typeof r.currency_code === "string" ? r.currency_code : ""
      if (!created_at || !currency_code) return []
      return [
        {
          line_item_id: String(r.line_item_id),
          offer_id: r.offer_id ? String(r.offer_id) : null,
          variant_id: r.variant_id ? String(r.variant_id) : null,
          title: typeof r.title === "string" ? r.title : "",
          quantity: Number(r.quantity ?? 0),
          unit_price_minor: asIntOrNull(r.unit_price_minor),
          is_tax_inclusive: r.is_tax_inclusive === true,
          created_at,
          currency_code: currency_code.toLowerCase(),
        },
      ]
    })
  } catch {
    return []
  }
}

/**
 * Was this exact amount a price uBid is recorded as having shown for this
 * offer, at or before the line was added?
 *
 * This is what makes an "it was ₱Y" statement a recorded fact rather than the
 * cart's arithmetic. BASELINE rows are excluded for the same reason the
 * discount guard excludes them: a baseline is where recording began, not a
 * price anyone was watched being offered.
 */
export const quotedPriceWasRecorded = async (
  knex: SqlRunner,
  offer_id: string,
  currency_code: string,
  amount_minor: number,
  at: Date
): Promise<boolean> => {
  try {
    const { rows } = await knex.raw(
      `SELECT 1
         FROM ubid_price_history h
         JOIN price_rule pr ON pr.price_id = h.price_id
                           AND pr.attribute = 'offer_id' AND pr.value = :o
                           AND pr.deleted_at IS NULL
        WHERE h.currency_code = :cur
          AND h.change_type <> 'BASELINE'
          AND h.amount_minor = :amt
          AND h.observed_at <= :at
        LIMIT 1`,
      { o: offer_id, cur: currency_code, amt: amount_minor, at }
    )
    return rows.length > 0
  } catch {
    return false
  }
}

/**
 * The price nudge for one line, or nothing.
 *
 * A tax-inclusive line is skipped outright: its `unit_price` and the catalogue
 * amount are not the same quantity, so a difference between them would be an
 * artefact of tax treatment presented to the buyer as a price change.
 */
const priceNudgeFor = async (
  knex: SqlRunner,
  line: CartLine,
  now: Date
): Promise<PriceIncreasedNudge | PriceDroppedNudge | null> => {
  if (!line.offer_id || line.unit_price_minor === null) return null
  if (line.is_tax_inclusive) return null

  const subject: CartNudgeSubject = {
    line_item_id: line.line_item_id,
    offer_id: line.offer_id,
    variant_id: line.variant_id,
    title: line.title,
    quantity: line.quantity,
  }

  let effective: Awaited<ReturnType<typeof effectivePriceFor>> = null
  try {
    effective = await effectivePriceFor(knex, line.offer_id, line.currency_code, now)
  } catch {
    return null
  }
  if (!effective) return null

  const in_cart = line.unit_price_minor
  if (effective.amount_minor === in_cart) return null

  if (effective.amount_minor > in_cart) {
    const recorded = await quotedPriceWasRecorded(
      knex, line.offer_id, line.currency_code, in_cart, line.created_at
    )
    if (!recorded) return null
    return {
      ...subject,
      kind: "price_increased",
      currency_code: line.currency_code,
      was_minor: in_cart,
      now_minor: effective.amount_minor,
    }
  }

  // Below here the price has fallen, which is a discount claim. The whole
  // claim — whether one may be made at all, and both of its numbers — comes
  // back from the substantiated-discount guard.
  let display: Awaited<ReturnType<typeof displayPriceFor>> = null
  try {
    display = await displayPriceFor(knex, line.offer_id, line.currency_code, {
      at: now,
      effective,
    })
  } catch {
    return null
  }
  if (
    !display ||
    display.was_minor === undefined ||
    display.discount_pct === undefined ||
    display.now_minor !== effective.amount_minor
  ) {
    return null
  }

  return {
    ...subject,
    kind: "price_dropped",
    currency_code: line.currency_code,
    was_minor: display.was_minor,
    now_minor: display.now_minor,
    discount_pct: display.discount_pct,
  }
}

/**
 * The low-stock nudge for one line, or nothing.
 *
 * 🔑 Unknown stock is not low stock. `stockForOffer` returns null where no
 * inventory level can be established, and zero is withheld as well — "only 0
 * left" in a cart is both absurd and a different message from the one this
 * nudge exists to carry.
 */
const lowStockNudgeFor = async (
  knex: SqlRunner,
  line: CartLine,
  threshold: number
): Promise<LowStockNudge | null> => {
  if (!line.offer_id) return null
  const remaining = await stockForOffer(knex, line.offer_id)
  if (remaining === null || remaining <= 0 || remaining > threshold) return null
  return {
    line_item_id: line.line_item_id,
    offer_id: line.offer_id,
    variant_id: line.variant_id,
    title: line.title,
    quantity: line.quantity,
    kind: "low_stock",
    remaining,
  }
}

export interface CartNudgesResult {
  cart_id: string
  /** uBid's clock, so nothing downstream reasons from the device's. */
  server_now: Date
  nudges: CartNudge[]
}

/**
 * Everything true and worth saying about this cart, decided on the server.
 *
 * The client renders this list and makes no decision of its own: a second
 * place for the thresholds and the discount rule to live is the one that
 * drifts. An empty `nudges` is the normal answer for a cart with nothing
 * notable in it.
 */
export const cartNudgesFor = async (
  knex: SqlRunner,
  cart_id: string,
  now: Date = new Date()
): Promise<CartNudgesResult> => {
  const nothing: CartNudgesResult = { cart_id, server_now: now, nudges: [] }

  const nudgesFlag = await flagFor(knex, "cart_nudges")
  // Flag off means no nudge and no query — the surface does not exist.
  if (!nudgesFlag.enabled) return nothing

  const lowStockFlag = await flagFor(knex, "low_stock_badge")
  const threshold = configInt(lowStockFlag, "threshold", 5)

  const lines = await cartLinesFor(knex, cart_id)
  const nudges: CartNudge[] = []

  for (const line of lines) {
    const price = await priceNudgeFor(knex, line, now)
    if (price) nudges.push(price)
    if (lowStockFlag.enabled) {
      const stock = await lowStockNudgeFor(knex, line, threshold)
      if (stock) nudges.push(stock)
    }
  }

  return { cart_id, server_now: now, nudges }
}
