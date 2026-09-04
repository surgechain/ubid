import { createEntitlement, deactivateEntitlement } from "./entitlement"
import { clearsFloor, resolvePolicy } from "./policy"
import { event, expireDue, getProposal, liveVersion, newId, offerContext, setStatus } from "./repo"
import type { PriceProposal } from "./types"

export class ProposalError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

/**
 * Deliberately generic. A buyer is told their amount is too low but never how
 * low, and the message is identical whatever the seller's threshold is — the
 * floor is the seller's negotiating position, and leaking it hands every future
 * buyer the minimum.
 */
const TOO_LOW = "This offer is too low. Try a higher amount."

export const createProposal = async (
  knex: any,
  input: { customerId: string; offerId: string; amount: number; quantity: number
           idempotencyKey?: string | null }
): Promise<PriceProposal> => {
  await expireDue(knex)

  if (!(input.amount > 0)) throw new ProposalError(400, "Enter an amount greater than zero.")
  if (!Number.isInteger(input.quantity) || input.quantity < 1) {
    throw new ProposalError(400, "Enter a whole quantity of at least one.")
  }

  // A repeated submit resolves to the proposal it already created.
  if (input.idempotencyKey) {
    const { rows } = await knex.raw(
      `SELECT * FROM ubid_price_proposal WHERE customer_id = :c AND idempotency_key = :k`,
      { c: input.customerId, k: input.idempotencyKey })
    if (rows[0]) return rows[0]
  }

  const offer = await offerContext(knex, input.offerId)
  if (!offer || offer.deleted_at) throw new ProposalError(404, "That listing is no longer available.")
  if (!offer.price_set_id) throw new ProposalError(409, "That listing cannot take offers yet.")

  const policy = await resolvePolicy(knex, offer.seller_id, input.offerId)
  if (!policy.enabled) throw new ProposalError(409, "This seller is not taking offers on this item.")
  if ((policy.blocked_customer_ids || []).includes(input.customerId)) {
    throw new ProposalError(409, "This seller is not taking offers from you.")
  }

  const base = offer.base_amount != null ? Number(offer.base_amount) : null
  if (base != null && input.amount >= base) {
    throw new ProposalError(400, "That is the listed price or higher — you can buy it now instead.")
  }

  // Abuse controls, applied before the floor so a spammer cannot use rejection
  // responses to probe for the threshold.
  const { rows: openRows } = await knex.raw(
    `SELECT count(*)::int AS n FROM ubid_price_proposal
      WHERE customer_id = :c AND offer_id = :o AND status IN ('OPEN','ACCEPTED')`,
    { c: input.customerId, o: input.offerId })
  if (openRows[0].n >= policy.max_open_per_buyer) {
    throw new ProposalError(429, "You already have offers open on this item. Wait for the seller to respond.")
  }
  const { rows: recentRows } = await knex.raw(
    `SELECT count(*)::int AS n FROM ubid_price_proposal
      WHERE customer_id = :c AND offer_id = :o
        AND created_at > now() - (:m || ' minutes')::interval`,
    { c: input.customerId, o: input.offerId, m: String(policy.cooldown_minutes) })
  if (recentRows[0].n > 0) {
    throw new ProposalError(429, "You just made an offer on this item. Try again in a few minutes.")
  }

  if (!clearsFloor(policy, input.amount, base)) {
    if (policy.auto_reject_below) throw new ProposalError(400, TOO_LOW)
  }

  const id = newId("pprop")
  const { rows } = await knex.raw(
    `INSERT INTO ubid_price_proposal
       (id, thread_id, version, offer_id, seller_id, customer_id, variant_id,
        proposed_by, amount, currency_code, quantity, status, expires_at, idempotency_key)
     VALUES (:id, :id, 1, :offer, :seller, :customer, :variant,
             'buyer', :amount, 'php', :qty, 'OPEN',
             now() + (:ttl || ' hours')::interval, :key)
     RETURNING *`,
    { id, offer: input.offerId, seller: offer.seller_id, customer: input.customerId,
      variant: offer.variant_id, amount: input.amount, qty: input.quantity,
      ttl: String(policy.proposal_ttl_hours), key: input.idempotencyKey ?? null })
  const proposal = rows[0] as PriceProposal
  await event(knex, proposal, "buyer", input.customerId, "proposal.created",
    { amount: input.amount, quantity: input.quantity })
  return proposal
}

const mustBeLive = async (knex: any, p: PriceProposal) => {
  const live = await liveVersion(knex, p.thread_id)
  if (!live || live.id !== p.id) {
    throw new ProposalError(409, "This offer has been superseded by a newer one.")
  }
}

/** Accept an exact version. Repeating it returns the same accepted proposal. */
export const accept = async (
  scope: any, knex: any, proposalId: string, actor: { type: "buyer" | "seller"; id: string },
  opts?: { entitlementTtlHours?: number; authoredBy?: string; mandateId?: string }
): Promise<PriceProposal> => {
  await expireDue(knex)
  const p = await getProposal(knex, proposalId)
  if (!p) throw new ProposalError(404, "Offer not found.")

  if (actor.type === "seller" && p.seller_id !== actor.id) throw new ProposalError(404, "Offer not found.")
  if (actor.type === "buyer" && p.customer_id !== actor.id) throw new ProposalError(404, "Offer not found.")
  // A seller accepts the buyer's proposal; a buyer accepts the seller's counter.
  if (actor.type === "seller" && p.proposed_by !== "buyer") {
    throw new ProposalError(409, "This is your own counter — the buyer accepts it.")
  }
  if (actor.type === "buyer" && p.proposed_by !== "seller") {
    throw new ProposalError(409, "This is your own offer — the seller accepts it.")
  }

  if (p.status === "ACCEPTED") return p                    // idempotent
  if (p.status !== "OPEN") throw new ProposalError(409, `This offer is ${p.status.toLowerCase()}.`)
  await mustBeLive(knex, p)

  const offer = await offerContext(knex, p.offer_id)
  if (!offer || offer.deleted_at) {
    await setStatus(knex, p.id, "SOLD_OUT")
    throw new ProposalError(409, "That listing is no longer available.")
  }

  const policy = await resolvePolicy(knex, p.seller_id, p.offer_id)
  const ttlHours = opts?.entitlementTtlHours ?? policy.entitlement_ttl_hours
  const ent = await createEntitlement(scope, p, offer.price_set_id, ttlHours)
  await setStatus(knex, p.id, "ACCEPTED", {
    entitlement_price_list_id: ent.price_list_id,
    entitlement_expires_at: ent.expires_at,
    ...(opts?.mandateId ? { mandate_id: opts.mandateId } : {}),
  })
  await event(knex, p, actor.type, actor.id, "proposal.accepted",
    { amount: Number(p.amount), price_list_id: ent.price_list_id })
  return (await getProposal(knex, p.id))!
}

/** A counter never edits an amount: it supersedes this version with the next one. */
export const counter = async (
  knex: any, proposalId: string, actor: { type: "buyer" | "seller"; id: string },
  amount: number, quantity?: number,
  opts?: { expiresInMinutes?: number; authoredBy?: string; mandateId?: string }
): Promise<PriceProposal> => {
  await expireDue(knex)
  const p = await getProposal(knex, proposalId)
  if (!p) throw new ProposalError(404, "Offer not found.")
  if (actor.type === "seller" && p.seller_id !== actor.id) throw new ProposalError(404, "Offer not found.")
  if (actor.type === "buyer" && p.customer_id !== actor.id) throw new ProposalError(404, "Offer not found.")
  if (p.status !== "OPEN") throw new ProposalError(409, `This offer is ${p.status.toLowerCase()}.`)
  if (!(amount > 0)) throw new ProposalError(400, "Enter an amount greater than zero.")
  await mustBeLive(knex, p)

  const policy = await resolvePolicy(knex, p.seller_id, p.offer_id)
  await setStatus(knex, p.id, "COUNTERED")

  const id = newId("pprop")
  const { rows } = await knex.raw(
    `INSERT INTO ubid_price_proposal
       (id, thread_id, version, parent_id, offer_id, seller_id, customer_id, variant_id,
        proposed_by, authored_by, mandate_id, amount, currency_code, quantity, status, expires_at)
     VALUES (:id, :thread, :version, :parent, :offer, :seller, :customer, :variant,
             :by, :authored, :mandate, :amount, :cur, :qty, 'OPEN',
             now() + (:ttl || ' minutes')::interval)
     RETURNING *`,
    { id, thread: p.thread_id, version: p.version + 1, parent: p.id, offer: p.offer_id,
      seller: p.seller_id, customer: p.customer_id, variant: p.variant_id,
      by: actor.type, authored: opts?.authoredBy ?? actor.type, mandate: opts?.mandateId ?? null,
      amount, cur: p.currency_code, qty: quantity ?? p.quantity,
      ttl: String(opts?.expiresInMinutes ?? policy.proposal_ttl_hours * 60) })
  const next = rows[0] as PriceProposal
  await event(knex, p, actor.type, actor.id, "proposal.countered",
    { from: Number(p.amount), to: amount, new_version: next.version, new_id: next.id })
  return next
}

export const decline = async (
  knex: any, proposalId: string, sellerId: string, reason?: string
): Promise<PriceProposal> => {
  const p = await getProposal(knex, proposalId)
  if (!p || p.seller_id !== sellerId) throw new ProposalError(404, "Offer not found.")
  if (p.status === "DECLINED") return p                    // idempotent
  if (p.status !== "OPEN") throw new ProposalError(409, `This offer is ${p.status.toLowerCase()}.`)
  await setStatus(knex, p.id, "DECLINED", { decline_reason: reason ?? null })
  await event(knex, p, "seller", sellerId, "proposal.declined", {})
  return (await getProposal(knex, p.id))!
}

export const withdraw = async (
  scope: any, knex: any, proposalId: string, customerId: string
): Promise<PriceProposal> => {
  const p = await getProposal(knex, proposalId)
  if (!p || p.customer_id !== customerId) throw new ProposalError(404, "Offer not found.")
  if (p.status === "WITHDRAWN") return p                   // idempotent
  if (!["OPEN", "ACCEPTED"].includes(p.status)) {
    throw new ProposalError(409, `This offer is ${p.status.toLowerCase()}.`)
  }
  await deactivateEntitlement(scope, p.entitlement_price_list_id)
  await setStatus(knex, p.id, "WITHDRAWN")
  await event(knex, p, "buyer", customerId, "proposal.withdrawn", {})
  return (await getProposal(knex, p.id))!
}

/** Called when an order consumes the entitlement: single-use, terminal. */
export const markPurchased = async (scope: any, knex: any, p: PriceProposal, orderId: string) => {
  await deactivateEntitlement(scope, p.entitlement_price_list_id)
  await setStatus(knex, p.id, "PURCHASED", { order_id: orderId })
  await event(knex, p, "system", null, "proposal.purchased", { order_id: orderId })
}
