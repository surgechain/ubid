/**
 * Merchandising price resolution.
 *
 * The public counterpart to `ubid-bargain/pricing.ts`. That module answers
 * "what can THIS buyer already pay" for the negotiation engine; this one
 * answers "what does any buyer see, and what may we honestly say about it".
 *
 * It deliberately does not duplicate the bargain module: the buyer-specific
 * entitlement logic stays there, because a negotiated price belongs to one
 * buyer and must never reach a public surface.
 *
 * 🔑 Every "was" price here comes from C-12 recorded history. There is no code
 * path in this module by which a seller-entered field, a baseline, or a
 * computed guess becomes a strikethrough.
 */

import {
  REFERENCE_WINDOW_DAYS, substantiateDiscount, UnsubstantiatedClaim,
} from "../ubid-price-history"

export { UnsubstantiatedClaim }

export type PriceSource = "BASE" | "PROMOTION"

export interface EffectivePrice {
  amount_minor: number
  source: PriceSource
  /** The promotional list responsible, when the source is a promotion. */
  price_list_id: string | null
  price_list_ends_at: Date | null
  currency_code: string
}

/**
 * The price any buyer would pay, at a point in time.
 *
 * `at` defaults to now. Passing a past instant answers what the storefront
 * WOULD have shown then — which is what makes a "was" claim checkable rather
 * than asserted.
 *
 * A price list is only applied inside its window. This is the guard behind the
 * known defect the Flash Deals design names: **an expired deal must not still
 * price a plain cart read.**
 *
 * The defect is structural rather than currently live: nothing in the system
 * demotes a sale list once its window closes, so `status` alone is not a safe
 * thing for any read to trust. Checked against production on 2026-09-04 —
 * eight price lists exist, six carry `status = 'active'` with `ends_at`
 * already past, **but all eight are soft-deleted**, so none of them can price
 * anything today. The window filter here is what keeps that true when a real
 * flash deal exists and is not deleted.
 */
export const effectivePriceFor = async (
  knex: any,
  offer_id: string,
  currency_code: string,
  at?: Date | string
): Promise<EffectivePrice | null> => {
  const when = at ?? new Date()

  const { rows: baseRows } = await knex.raw(
    `SELECT round(p.amount * 100)::bigint AS amount_minor
       FROM price p
       JOIN price_rule pr ON pr.price_id = p.id AND pr.attribute = 'offer_id'
                         AND pr.value = :o AND pr.deleted_at IS NULL
      WHERE p.deleted_at IS NULL AND p.price_list_id IS NULL
        AND p.currency_code = :cur
      ORDER BY p.amount ASC
      LIMIT 1`,
    { o: offer_id, cur: currency_code }
  )
  const base = baseRows[0] ? Number(baseRows[0].amount_minor) : null

  const { rows: promoRows } = await knex.raw(
    `SELECT round(p.amount * 100)::bigint AS amount_minor, pl.id AS price_list_id,
            pl.ends_at
       FROM price p
       JOIN price_rule pr ON pr.price_id = p.id AND pr.attribute = 'offer_id'
                         AND pr.value = :o AND pr.deleted_at IS NULL
       JOIN price_list pl ON pl.id = p.price_list_id AND pl.deleted_at IS NULL
      WHERE p.deleted_at IS NULL AND p.currency_code = :cur
        AND pl.status = 'active'
        AND (pl.starts_at IS NULL OR pl.starts_at <= :at)
        AND (pl.ends_at   IS NULL OR pl.ends_at   >  :at)
        -- A list carrying rules is scoped to somebody: a negotiated
        -- entitlement, a customer group. It is not a public price and must
        -- never appear on a public surface.
        AND NOT EXISTS (SELECT 1 FROM price_list_rule plr
                         WHERE plr.price_list_id = pl.id AND plr.deleted_at IS NULL)
      ORDER BY p.amount ASC
      LIMIT 1`,
    { o: offer_id, cur: currency_code, at: when }
  )
  const promo = promoRows[0] ? Number(promoRows[0].amount_minor) : null

  if (base === null && promo === null) return null
  if (promo !== null && (base === null || promo < base)) {
    return {
      amount_minor: promo,
      source: "PROMOTION",
      price_list_id: promoRows[0].price_list_id,
      price_list_ends_at: promoRows[0].ends_at ? new Date(promoRows[0].ends_at) : null,
      currency_code,
    }
  }
  return {
    amount_minor: base as number,
    source: "BASE",
    price_list_id: null,
    price_list_ends_at: null,
    currency_code,
  }
}

export interface DisplayPrice {
  now_minor: number
  source: PriceSource
  ends_at: Date | null
  /** Present only when history can back it. */
  was_minor?: number
  discount_pct?: number
  /** Why there is no "was", when there is none. Shown to no one; logged. */
  unsubstantiated_reason?: string
}

/**
 * What the storefront may display.
 *
 * The shape a merchandising surface wants — "₱1,499, was ₱1,999, −25%" — with
 * the strikethrough attached ONLY when C-12 history supports it. When it does
 * not, the price is returned alone with the reason recorded, rather than the
 * claim being softened into something vaguer but still unfounded.
 */
export const displayPriceFor = async (
  knex: any,
  offer_id: string,
  currency_code: string,
  opts: { window_days?: number } = {}
): Promise<DisplayPrice | null> => {
  const effective = await effectivePriceFor(knex, offer_id, currency_code)
  if (!effective) return null

  const out: DisplayPrice = {
    now_minor: effective.amount_minor,
    source: effective.source,
    ends_at: effective.price_list_ends_at,
  }

  // The "was" is drawn from the BASE price's recorded history, not from the
  // promotional row: the question a buyer is asking is "what would I normally
  // have paid", and that is the base price's story.
  const { rows: priceRows } = await knex.raw(
    `SELECT p.id FROM price p
       JOIN price_rule pr ON pr.price_id = p.id AND pr.attribute = 'offer_id'
                         AND pr.value = :o AND pr.deleted_at IS NULL
      WHERE p.deleted_at IS NULL AND p.price_list_id IS NULL AND p.currency_code = :cur
      LIMIT 1`,
    { o: offer_id, cur: currency_code }
  )
  if (!priceRows[0]) {
    out.unsubstantiated_reason = "no base price to draw history from"
    return out
  }

  const since = new Date(
    Date.now() - (opts.window_days ?? REFERENCE_WINDOW_DAYS) * 86400000
  )
  try {
    const s = await substantiateDiscount(knex, priceRows[0].id, effective.amount_minor, since)
    out.was_minor = s.was_minor
    out.discount_pct = s.discount_pct
  } catch (e) {
    if (e instanceof UnsubstantiatedClaim) {
      out.unsubstantiated_reason = e.message
    } else {
      throw e
    }
  }
  return out
}

/**
 * The known defect, made visible.
 *
 * A price list whose window has closed but whose status is still `active`
 * AND which is not deleted. Every read that filters on the window is safe;
 * every read that trusts `status` alone silently keeps selling an expired
 * deal. Production currently returns none — the only expired-and-active rows
 * are soft-deleted test artifacts — which is the answer this detector is for:
 * knowing, rather than assuming.
 */
export const expiredButActiveLists = async (
  knex: any
): Promise<Array<{ id: string; title: string; ends_at: Date }>> => {
  const { rows } = await knex.raw(
    `SELECT id, title, ends_at FROM price_list
      WHERE deleted_at IS NULL AND status = 'active'
        AND ends_at IS NOT NULL AND ends_at <= now()
      ORDER BY ends_at ASC`
  )
  return rows.map((r: any) => ({ id: r.id, title: r.title, ends_at: new Date(r.ends_at) }))
}

/**
 * Close the window structurally.
 *
 * Mirrors the entitlement sweeper the proposals lane already runs. Deliberately
 * only touches lists whose `ends_at` has genuinely passed — by definition those
 * should price nothing, so demoting them can only remove an offer nobody was
 * entitled to any more.
 */
export const sweepExpiredPriceLists = async (knex: any): Promise<{ swept: string[] }> => {
  const { rows } = await knex.raw(
    `UPDATE price_list
        SET status = 'draft', updated_at = now()
      WHERE deleted_at IS NULL AND status = 'active'
        AND ends_at IS NOT NULL AND ends_at <= now()
      RETURNING id`
  )
  return { swept: rows.map((r: any) => r.id) }
}
