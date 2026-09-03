import { newId } from "./repo"
import type { ProposalPolicy } from "./types"

const DEFAULTS = {
  enabled: true,
  min_amount: null as number | null,
  min_percent_of_price: null as number | null,
  auto_reject_below: true,
  proposal_ttl_hours: 48,
  entitlement_ttl_hours: 24,
  max_open_per_buyer: 3,
  cooldown_minutes: 2,
  blocked_customer_ids: [] as string[],
}

/** Resolved most specific first: this listing, then the seller, then the platform. */
export const resolvePolicy = async (
  knex: any, sellerId: string, offerId: string
): Promise<ProposalPolicy> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_price_proposal_policy
      WHERE seller_id = :s AND (offer_id = :o OR offer_id IS NULL)
      ORDER BY offer_id NULLS LAST LIMIT 1`, { s: sellerId, o: offerId })
  const r = rows[0]
  return {
    seller_id: sellerId,
    offer_id: r?.offer_id ?? null,
    enabled: r?.enabled ?? DEFAULTS.enabled,
    min_amount: r?.min_amount != null ? Number(r.min_amount) : DEFAULTS.min_amount,
    min_percent_of_price: r?.min_percent_of_price != null
      ? Number(r.min_percent_of_price) : DEFAULTS.min_percent_of_price,
    auto_reject_below: r?.auto_reject_below ?? DEFAULTS.auto_reject_below,
    proposal_ttl_hours: r?.proposal_ttl_hours ?? DEFAULTS.proposal_ttl_hours,
    entitlement_ttl_hours: r?.entitlement_ttl_hours ?? DEFAULTS.entitlement_ttl_hours,
    max_open_per_buyer: r?.max_open_per_buyer ?? DEFAULTS.max_open_per_buyer,
    cooldown_minutes: r?.cooldown_minutes ?? DEFAULTS.cooldown_minutes,
    blocked_customer_ids: r?.blocked_customer_ids ?? DEFAULTS.blocked_customer_ids,
  }
}

export const upsertPolicy = async (
  knex: any, sellerId: string, offerId: string | null, patch: Record<string, any>
) => {
  const cols = ["enabled","min_amount","min_percent_of_price","auto_reject_below",
    "proposal_ttl_hours","entitlement_ttl_hours","max_open_per_buyer","cooldown_minutes"]
  const present = cols.filter((c) => patch[c] !== undefined)
  const { rows } = await knex.raw(
    `SELECT id FROM ubid_price_proposal_policy
      WHERE seller_id = :s AND ${offerId ? "offer_id = :o" : "offer_id IS NULL"}`,
    { s: sellerId, o: offerId })
  if (rows.length) {
    if (!present.length) return rows[0].id
    const binds: any = { id: rows[0].id }
    const sets = present.map((c) => { binds[c] = patch[c]; return `${c} = :${c}` })
    await knex.raw(
      `UPDATE ubid_price_proposal_policy SET ${sets.join(", ")}, updated_at = now() WHERE id = :id`, binds)
    return rows[0].id
  }
  const id = newId("pppol")
  const binds: any = { id, s: sellerId, o: offerId }
  const names = present.join(", ")
  const values = present.map((c) => { binds[c] = patch[c]; return `:${c}` }).join(", ")
  await knex.raw(
    `INSERT INTO ubid_price_proposal_policy (id, seller_id, offer_id${names ? ", " + names : ""})
     VALUES (:id, :s, :o${values ? ", " + values : ""})`, binds)
  return id
}

/**
 * The floor is PRIVATE. This returns only whether the amount clears it — callers
 * must never put the number, or a threshold-shaped hint, into a buyer response.
 */
export const clearsFloor = (
  policy: ProposalPolicy, amount: number, basePrice: number | null
): boolean => {
  if (policy.min_amount != null && amount < policy.min_amount) return false
  if (policy.min_percent_of_price != null && basePrice != null &&
      amount < (basePrice * policy.min_percent_of_price) / 100) return false
  return true
}
