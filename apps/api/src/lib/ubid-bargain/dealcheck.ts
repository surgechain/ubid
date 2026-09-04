import { accept, counter, decline, ProposalError } from "../ubid-proposals/service"
import { event, expireDue, newId, offerContext } from "../ubid-proposals/repo"
import { decide } from "./engine"
import { resolveMandate } from "./mandate"
import { priceContextFor } from "./pricing"
import { CONSUMER_COPY, type Decision, type Mandate } from "./types"

export type DealCheckOutcome = "DEAL" | "COUNTER" | "ALREADY_BETTER" | "NO_DEAL"

const peso = (n: number) =>
  "₱" + Number(n).toLocaleString("en-PH", { maximumFractionDigits: 2 })

const record = async (
  knex: any, row: {
    customerId: string; offerId: string; threadId?: string | null
    proposalId?: string | null; mandateId?: string | null
    decision: string; rule: string; inputs: Record<string, unknown>; amount?: number | null
  }
) => {
  await knex.raw(
    `INSERT INTO ubid_bargain_decision
       (id, customer_id, offer_id, thread_id, proposal_id, mandate_id, decision, rule, inputs, output_amount)
     VALUES (:id,:c,:o,:t,:p,:m,:d,:r,:i::jsonb,:a)`,
    { id: newId("bdec"), c: row.customerId, o: row.offerId, t: row.threadId ?? null,
      p: row.proposalId ?? null, m: row.mandateId ?? null, d: row.decision, r: row.rule,
      i: JSON.stringify(row.inputs), a: row.amount ?? null })
}

/** The buyer's live negotiation on this listing, if any. */
const liveThread = async (knex: any, customerId: string, offerId: string) => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_price_proposal
      WHERE customer_id = :c AND offer_id = :o AND status = 'OPEN'
      ORDER BY version DESC LIMIT 1`, { c: customerId, o: offerId })
  return rows[0] ?? null
}

/**
 * Deal Check — the consumer experience.
 *
 * It asks the engine for a decision, has PriceProposal execute it, records the
 * evidence, and words the outcome. It never reads a floor or a threshold, and it
 * speaks as uBid: no human seller was involved, so nothing here says one was.
 */
export const dealCheck = async (
  scope: any, knex: any,
  input: { customerId: string; offerId: string; amount: number; quantity?: number }
): Promise<{
  outcome: DealCheckOutcome; message: string; amount: number | null
  price_proposal_id?: string; expires_at?: string | null; effective_price: number | null
}> => {
  await expireDue(knex)
  const quantity = Math.max(1, Math.floor(input.quantity ?? 1))
  const B = Number(input.amount)
  if (!(B > 0)) throw new ProposalError(400, "Enter an amount greater than zero.")

  const offer = await offerContext(knex, input.offerId)
  if (!offer || offer.deleted_at) throw new ProposalError(404, "That listing is no longer available.")

  const pc = await priceContextFor(knex, input.offerId, input.customerId)
  if (pc.effective == null) throw new ProposalError(409, "That listing cannot take offers yet.")

  const mandate: Mandate | null = await resolveMandate(knex, offer.seller_id, input.offerId)
  const live = await liveThread(knex, input.customerId, input.offerId)
  const round = live ? live.version : 0

  const inputs = {
    E: pc.effective, B, quantity, round, stock: pc.stock,
    live_entitlements: pc.liveEntitlements, promotion_active: pc.promotionActive,
    mandate_version: mandate?.version ?? null,
  }

  // --- abuse limits, applied before the decision so refusals cannot be used to probe
  if (mandate && mandate.authority_mode !== "none") {
    const { rows: dayRows } = await knex.raw(
      `SELECT count(*)::int AS n FROM ubid_bargain_decision
        WHERE customer_id = :c AND at > now() - interval '1 day'`, { c: input.customerId })
    if (dayRows[0].n >= mandate.max_per_buyer_per_day) {
      await record(knex, { customerId: input.customerId, offerId: input.offerId,
        mandateId: mandate.id, decision: "BLOCKED", rule: "daily_limit", inputs })
      return { outcome: "NO_DEAL", amount: null, effective_price: pc.effective,
        message: "You've checked a lot of prices today. Try again tomorrow." }
    }
    if (!live) {
      const { rows: coolRows } = await knex.raw(
        `SELECT count(*)::int AS n FROM ubid_bargain_decision
          WHERE customer_id = :c AND offer_id = :o
            AND at > now() - (:m || ' minutes')::interval
            AND decision IN ('DECLINE','ACCEPT')`,
        { c: input.customerId, o: input.offerId, m: String(mandate.cooldown_minutes) })
      if (coolRows[0].n > 0) {
        await record(knex, { customerId: input.customerId, offerId: input.offerId,
          mandateId: mandate.id, decision: "BLOCKED", rule: "cooldown", inputs })
        return { outcome: "NO_DEAL", amount: null, effective_price: pc.effective,
          message: `We couldn't get that price. You can still buy it for ${peso(pc.effective)}.` }
      }
    }
  }

  const d: Decision = decide({
    E: pc.effective, B, quantity, round, mandate, stock: pc.stock,
    liveEntitlements: pc.liveEntitlements, promotionActive: pc.promotionActive,
  })

  // ---- ALREADY_BETTER never creates a proposal: there is nothing to negotiate.
  if (d.decision === "ALREADY_BETTER") {
    await record(knex, { customerId: input.customerId, offerId: input.offerId,
      mandateId: mandate?.id, decision: d.decision, rule: d.rule, inputs, amount: pc.effective })
    return { outcome: "ALREADY_BETTER", amount: pc.effective, effective_price: pc.effective,
      message: CONSUMER_COPY.ALREADY_BETTER(peso(pc.effective)) }
  }

  // ---- materialise the buyer's offer as a PriceProposal version
  let buyerVersion: any
  if (live) {
    buyerVersion = await counter(knex, live.id, { type: "buyer", id: input.customerId }, B, quantity)
  } else {
    const id = newId("pprop")
    const { rows } = await knex.raw(
      `INSERT INTO ubid_price_proposal
         (id, thread_id, version, offer_id, seller_id, customer_id, variant_id,
          proposed_by, authored_by, amount, currency_code, quantity, status, expires_at)
       VALUES (:id, :id, 1, :offer, :seller, :customer, :variant,
               'buyer', 'buyer', :amount, 'php', :qty, 'OPEN',
               now() + (:ttl || ' minutes')::interval)
       RETURNING *`,
      { id, offer: input.offerId, seller: offer.seller_id, customer: input.customerId,
        variant: offer.variant_id, amount: B, qty: quantity,
        ttl: String(mandate?.counter_ttl_minutes ?? 30) })
    buyerVersion = rows[0]
    await event(knex, buyerVersion, "buyer", input.customerId, "proposal.created",
      { amount: B, quantity, via: "deal_check" })
  }

  const base = { customerId: input.customerId, offerId: input.offerId,
    threadId: buyerVersion.thread_id, proposalId: buyerVersion.id,
    mandateId: mandate?.id, inputs }

  if (d.decision === "ACCEPT") {
    const accepted = await accept(scope, knex, buyerVersion.id,
      { type: "seller", id: offer.seller_id },
      { entitlementTtlHours: mandate?.entitlement_ttl_hours, authoredBy: "ubid_agent", mandateId: mandate?.id })
    await record(knex, { ...base, decision: d.decision, rule: d.rule, amount: Number(accepted.amount) })
    return { outcome: "DEAL", amount: Number(accepted.amount), effective_price: pc.effective,
      price_proposal_id: accepted.id, expires_at: accepted.entitlement_expires_at,
      message: CONSUMER_COPY.DEAL(peso(Number(accepted.amount))) }
  }

  if (d.decision === "COUNTER" && d.amount != null) {
    const countered = await counter(knex, buyerVersion.id,
      { type: "seller", id: offer.seller_id }, d.amount, quantity,
      { expiresInMinutes: mandate?.counter_ttl_minutes ?? 30,
        authoredBy: "ubid_agent", mandateId: mandate?.id })
    await record(knex, { ...base, proposalId: countered.id, decision: d.decision, rule: d.rule, amount: d.amount })
    return { outcome: "COUNTER", amount: d.amount, effective_price: pc.effective,
      price_proposal_id: countered.id, expires_at: countered.expires_at,
      message: CONSUMER_COPY.COUNTER(peso(d.amount)) }
  }

  if (d.decision === "DECLINE") {
    await decline(knex, buyerVersion.id, offer.seller_id, d.rule)
    await record(knex, { ...base, decision: d.decision, rule: d.rule })
    return { outcome: "NO_DEAL", amount: null, effective_price: pc.effective,
      message: CONSUMER_COPY.NO_DEAL(peso(pc.effective)) }
  }

  // ESCALATE: left OPEN for a human seller (the ADR-005 path). Deliberately
  // indistinguishable from a decline to the buyer, in body and in timing.
  await record(knex, { ...base, decision: "ESCALATE", rule: d.rule })
  return { outcome: "NO_DEAL", amount: null, effective_price: pc.effective,
    price_proposal_id: buyerVersion.id,
    message: CONSUMER_COPY.NO_DEAL(peso(pc.effective)) }
}
