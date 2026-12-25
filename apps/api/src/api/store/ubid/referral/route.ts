import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { ReferralRejected } from "../../../../lib/ubid-referral/errors"
import {
  ensureInviteCode,
  inviteCodeFor,
  referralsByReferrer,
} from "../../../../lib/ubid-referral/invite"
import { publishedRewards } from "../../../../lib/ubid-referral/rewards"
import type { Referral, SqlRunner } from "../../../../lib/ubid-referral/types"

/**
 * /store/ubid/referral — my invite link, and what it has earned.
 *
 * The route decides nothing. It resolves who is asking and hands the work to
 * `ubid-referral`, so the rule about when a referral pays lives in one place
 * and cannot be reached through a laxer door.
 *
 * 🔑 What this endpoint will never do is credit anybody. Nothing reachable from
 * here grants: `invite.ts` does not import the ledger at all, and payout runs
 * from a carrier-confirmed delivery. A storefront cannot make a referral pay by
 * calling an API, which is the point of the rule.
 *
 * 🔑 The invited friends are returned MASKED. A referrer learns that someone
 * they invited has qualified and what it paid them; they do not learn that
 * person's customer id, because an invite is not a licence to enumerate other
 * accounts.
 */

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

interface InvitedView {
  status: Referral["status"]
  linked_at: string
  qualified_at: string | null
  paid_at: string | null
  /** What the referrer earned from this invite. Null until it paid. */
  earned_minor: number | null
  currency_code: string | null
}

const invitedView = (r: Referral): InvitedView => ({
  status: r.status,
  linked_at: r.linked_at.toISOString(),
  qualified_at: r.qualified_at ? r.qualified_at.toISOString() : null,
  paid_at: r.paid_at ? r.paid_at.toISOString() : null,
  earned_minor: r.reward_referrer_minor,
  currency_code: r.currency_code,
})

export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customerId = customerOf(req)
  if (!customerId) {
    return res.status(401).json({ message: "Sign in to see your invite link." })
  }
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)

  // Off is indistinguishable from "you have no code yet", deliberately: a
  // switched-off feature should not advertise itself.
  const rewards = await publishedRewards(knex)
  if (!rewards) {
    return res.json({ enabled: false, code: null, rewards: null, invited: [] })
  }

  const code = await inviteCodeFor(knex, customerId)
  const invited = await referralsByReferrer(knex, customerId)

  res.json({
    enabled: true,
    code: code ? code.code : null,
    // Published, like the wheel's odds: the amounts shown are the amounts the
    // payout path reads, from the same flag config.
    rewards,
    // Stated so the storefront cannot quietly promise a faster payout than the
    // one the server will honour.
    pays_when: "the friend's first order is paid and delivered",
    invited: invited.map(invitedView),
    earned_minor: invited.reduce((sum, r) => sum + (r.reward_referrer_minor ?? 0), 0),
  })
}

/** POST — mint my invite code if I do not have one. Pays nothing. */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customerId = customerOf(req)
  if (!customerId) {
    return res.status(401).json({ message: "Sign in to get an invite link." })
  }
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  try {
    const code = await ensureInviteCode(knex, customerId)
    res.status(201).json({ code: code.code })
  } catch (e) {
    if (e instanceof ReferralRejected) {
      return res.status(e.code === "FEATURE_OFF" ? 404 : 400).json({
        message: e.message,
        code: e.code,
      })
    }
    throw e
  }
}
