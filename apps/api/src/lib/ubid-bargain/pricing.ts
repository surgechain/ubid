/**
 * The EFFECTIVE price: the lowest price this buyer can already obtain right now.
 *
 * ADR-006 ruling 5 makes this a CEILING, not a comparison. Everything the engine
 * decides is measured against it: percentage floors are percentages OF it, and
 * an offer at or above it is answered "you can already buy it for less" rather
 * than accepted.
 *
 * It includes:
 *   - the seller's base price
 *   - any promotional price list that applies to everyone (Flash Deals)
 *   - a negotiated entitlement THIS buyer already holds
 * It must never include another buyer's negotiated price.
 */
export interface PriceContext {
  base: number | null
  effective: number | null
  promotionActive: boolean
  stock: number
  liveEntitlements: number
  currency: string
}

export const priceContextFor = async (
  knex: any, offerId: string, customerId: string
): Promise<PriceContext> => {
  const { rows: baseRows } = await knex.raw(
    `SELECT p.amount::numeric AS amount, p.currency_code
       FROM price p
       JOIN price_rule pr ON pr.price_id = p.id AND pr.attribute = 'offer_id'
                         AND pr.value = :o AND pr.deleted_at IS NULL
      WHERE p.deleted_at IS NULL AND p.price_list_id IS NULL AND p.currency_code = 'php'
      LIMIT 1`, { o: offerId })
  const base = baseRows[0] ? Number(baseRows[0].amount) : null

  // Promotional prices: an ACTIVE, in-window price list carrying no buyer-specific
  // rule. A list scoped to a price_proposal_id belongs to one buyer and is not a
  // price "already available" to anyone else.
  const { rows: promoRows } = await knex.raw(
    `SELECT MIN(p.amount::numeric) AS amount
       FROM price p
       JOIN price_rule pr ON pr.price_id = p.id AND pr.attribute = 'offer_id'
                         AND pr.value = :o AND pr.deleted_at IS NULL
       JOIN price_list pl ON pl.id = p.price_list_id AND pl.deleted_at IS NULL
      WHERE p.deleted_at IS NULL AND p.currency_code = 'php'
        AND pl.status = 'active'
        AND (pl.starts_at IS NULL OR pl.starts_at <= now())
        AND (pl.ends_at   IS NULL OR pl.ends_at   >  now())
        AND NOT EXISTS (SELECT 1 FROM price_list_rule plr
                         WHERE plr.price_list_id = pl.id AND plr.deleted_at IS NULL)`,
    { o: offerId })
  const promo = promoRows[0]?.amount != null ? Number(promoRows[0].amount) : null

  // An entitlement this buyer already holds is part of what they can already pay.
  const { rows: mineRows } = await knex.raw(
    `SELECT MIN(p.amount::numeric) AS amount
       FROM ubid_price_proposal pp
       JOIN price_list pl ON pl.id = pp.entitlement_price_list_id AND pl.status = 'active'
                         AND pl.deleted_at IS NULL
       JOIN price p ON p.price_list_id = pl.id AND p.deleted_at IS NULL
      WHERE pp.customer_id = :c AND pp.offer_id = :o AND pp.status = 'ACCEPTED'
        AND pp.order_id IS NULL
        AND (pp.entitlement_expires_at IS NULL OR pp.entitlement_expires_at > now())`,
    { c: customerId, o: offerId })
  const mine = mineRows[0]?.amount != null ? Number(mineRows[0].amount) : null

  const candidates = [base, promo, mine].filter((v): v is number => v != null)
  const effective = candidates.length ? Math.min(...candidates) : null

  const { rows: stockRows } = await knex.raw(
    `SELECT COALESCE(SUM(il.stocked_quantity - il.reserved_quantity), 0) AS available
       FROM offer_inventory_item oii
       JOIN inventory_level il ON il.inventory_item_id = oii.inventory_item_id
                              AND il.deleted_at IS NULL
      WHERE oii.offer_id = :o AND oii.deleted_at IS NULL`, { o: offerId })

  const { rows: entRows } = await knex.raw(
    `SELECT count(*)::int AS n FROM ubid_price_proposal
      WHERE offer_id = :o AND status = 'ACCEPTED' AND order_id IS NULL
        AND (entitlement_expires_at IS NULL OR entitlement_expires_at > now())`, { o: offerId })

  return {
    base,
    effective,
    promotionActive: promo != null && (base == null || promo < base),
    stock: Number(stockRows[0]?.available ?? 0),
    liveEntitlements: Number(entRows[0]?.n ?? 0),
    currency: baseRows[0]?.currency_code ?? "php",
  }
}
