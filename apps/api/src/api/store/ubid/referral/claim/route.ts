import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { ReferralRejected } from "../../../../../lib/ubid-referral/errors"
import { linkReferral } from "../../../../../lib/ubid-referral/invite"
import type { SqlRunner } from "../../../../../lib/ubid-referral/types"

/**
 * POST /store/ubid/referral/claim — tie my new account to an invite code.
 *
 * ⛔ THIS IS THE SIGNUP PATH, AND IT PAYS NOTHING. It records a link and
 * returns `status: "LINKED"`, which is the only status it can produce. Credit
 * happens later, when a carrier confirms the first order was delivered and
 * uBid's ledger holds the capture for it — and it happens from the delivery,
 * not from anything a client can call.
 *
 * 🔑 The referrer is taken from the CODE, never from the request body. A body
 * that named the referrer would let an account nominate whoever it liked, which
 * is a mutual-referral farm with extra steps.
 */

const customerOf = (req: AuthenticatedMedusaRequest): string | null =>
  req.auth_context?.actor_id ?? null

/**
 * A refusal the caller may be told about, and one it may not.
 *
 * 409 for "this account cannot be referred" (already referred, mutual, an
 * existing customer): nothing in the request is wrong and the buyer cannot fix
 * it by retyping. 400 for a code that is not a code. 404 when the feature is
 * off, so a disabled surface is indistinguishable from an absent one.
 */
const STATUS: Record<string, number> = {
  FEATURE_OFF: 404,
  NO_ACCOUNT: 401,
  UNKNOWN_CODE: 400,
  REVOKED_CODE: 400,
  SELF_REFERRAL: 409,
  MUTUAL_REFERRAL: 409,
  ALREADY_REFERRED: 409,
  EXISTING_CUSTOMER: 409,
  REWARD_CONFIG: 503,
}

export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const customerId = customerOf(req)
  if (!customerId) {
    return res.status(401).json({ message: "Sign in to claim an invite." })
  }
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const body = (req.body ?? {}) as { code?: unknown }

  try {
    const referral = await linkReferral(knex, {
      code: body.code,
      referred_customer_id: customerId,
    })
    res.status(201).json({
      status: referral.status,
      linked_at: referral.linked_at.toISOString(),
      // Said plainly, because the alternative is a buyer who believes credit
      // has already landed and reads the empty balance as a bug.
      credited: false,
      credited_when: "your first order is paid and delivered",
    })
  } catch (e) {
    if (e instanceof ReferralRejected) {
      return res
        .status(STATUS[e.code] ?? 400)
        .json({ message: e.message, code: e.code })
    }
    throw e
  }
}
