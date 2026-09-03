import crypto from "crypto"
import type { PriceProposal, ProposalStatus } from "./types"

export const newId = (prefix: string) =>
  `${prefix}_${crypto.randomBytes(12).toString("hex")}`

export const event = async (
  knex: any, proposal: PriceProposal | { id: string; thread_id: string },
  actorType: "buyer" | "seller" | "system" | "admin",
  actorId: string | null, type: string, payload: Record<string, unknown> = {}
) => {
  await knex.raw(
    `INSERT INTO ubid_price_proposal_event (id, proposal_id, thread_id, actor_type, actor_id, type, payload)
     VALUES (:id,:p,:t,:at,:ai,:ty,:pl::jsonb)`,
    { id: newId("ppev"), p: proposal.id, t: proposal.thread_id, at: actorType,
      ai: actorId, ty: type, pl: JSON.stringify(payload) })
}

export const getProposal = async (knex: any, id: string): Promise<PriceProposal | null> => {
  const { rows } = await knex.raw(`SELECT * FROM ubid_price_proposal WHERE id = :id`, { id })
  return rows[0] ?? null
}

export const liveVersion = async (knex: any, threadId: string): Promise<PriceProposal | null> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_price_proposal WHERE thread_id = :t AND status = 'OPEN'`, { t: threadId })
  return rows[0] ?? null
}

export const setStatus = async (
  knex: any, id: string, status: ProposalStatus, extra: Record<string, any> = {}
) => {
  const sets = ["status = :status", "updated_at = now()"]
  const binds: Record<string, any> = { id, status }
  for (const [k, v] of Object.entries(extra)) { sets.push(`${k} = :${k}`); binds[k] = v }
  await knex.raw(`UPDATE ubid_price_proposal SET ${sets.join(", ")} WHERE id = :id`, binds)
}

/**
 * Lazy expiry. A proposal whose clock has run out is expired the moment anyone
 * looks, so an unattended queue cannot leave a stale entitlement usable — the
 * price list's own `ends_at` is the second line of defence at pricing time.
 */
export const expireDue = async (knex: any) => {
  await knex.raw(
    `UPDATE ubid_price_proposal
        SET status = 'EXPIRED', updated_at = now()
      WHERE status = 'OPEN' AND expires_at <= now()`)
  await knex.raw(
    `UPDATE ubid_price_proposal
        SET status = 'EXPIRED', updated_at = now()
      WHERE status = 'ACCEPTED' AND entitlement_expires_at IS NOT NULL
        AND entitlement_expires_at <= now() AND order_id IS NULL`)
  await knex.raw(
    `UPDATE price_list SET status = 'draft', updated_at = now()
      WHERE status = 'active' AND ends_at IS NOT NULL AND ends_at <= now()
        AND id IN (SELECT entitlement_price_list_id FROM ubid_price_proposal
                    WHERE entitlement_price_list_id IS NOT NULL)`)
}

export const listForCustomer = async (knex: any, customerId: string) => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_price_proposal WHERE customer_id = :c ORDER BY created_at DESC LIMIT 200`,
    { c: customerId })
  return rows as PriceProposal[]
}

export const listForSeller = async (knex: any, sellerId: string) => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_price_proposal WHERE seller_id = :s ORDER BY created_at DESC LIMIT 200`,
    { s: sellerId })
  return rows as PriceProposal[]
}

/** The SellerOffer being negotiated: its seller, variant, price set and base price. */
export const offerContext = async (knex: any, offerId: string) => {
  const { rows } = await knex.raw(
    `SELECT o.id, o.seller_id, o.variant_id, o.deleted_at,
            pvps.price_set_id,
            (SELECT p.amount FROM price p
               JOIN price_rule pr ON pr.price_id = p.id AND pr.attribute = 'offer_id'
                                 AND pr.value = o.id AND pr.deleted_at IS NULL
              WHERE p.deleted_at IS NULL AND p.currency_code = 'php'
                AND p.price_list_id IS NULL LIMIT 1) AS base_amount,
            COALESCE((SELECT SUM(il.stocked_quantity - il.reserved_quantity)
                        FROM offer_inventory_item oii
                        JOIN inventory_level il ON il.inventory_item_id = oii.inventory_item_id
                                               AND il.deleted_at IS NULL
                       WHERE oii.offer_id = o.id AND oii.deleted_at IS NULL), 0) AS available
       FROM offer o
       LEFT JOIN product_variant_price_set pvps
              ON pvps.variant_id = o.variant_id AND pvps.deleted_at IS NULL
      WHERE o.id = :o`, { o: offerId })
  return rows[0] ?? null
}
