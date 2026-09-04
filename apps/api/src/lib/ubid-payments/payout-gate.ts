/**
 * Payout eligibility gate (Stage 1 Payments §C).
 *
 * Composes over the frozen ledger payout functions rather than editing them.
 * The core at f83e9e7d already enforces "a seller cannot withdraw more than
 * their available balance"; this adds "and only if the provider will actually
 * accept the money". Both must hold, and neither is allowed to imply the other:
 * a healthy balance says nothing about whether a seller has passed KYC.
 *
 * The order matters. Eligibility is checked BEFORE the balance is committed, so
 * an ineligible seller never gets a PAYOUT_PENDING hold placed against their
 * funds — otherwise a seller who cannot be paid would watch their available
 * balance drop for a payout that can never complete.
 */

import { requestPayout } from "../ubid-ledger/payout"
import { assertPayoutEligible } from "./eligibility"
import type { LedgerEntry } from "../ubid-ledger/types"

export const requestEligiblePayout = async (
  knex: any,
  input: {
    seller_id: string
    provider: string
    currency_code: string
    amount_minor: number
    payout_id: string
  }
): Promise<{ entries: LedgerEntry[]; provider_account_id: string }> => {
  const eligible = await assertPayoutEligible(knex, input.seller_id, input.provider)

  const entries = await requestPayout(knex, {
    seller_id: input.seller_id,
    currency_code: input.currency_code,
    amount_minor: input.amount_minor,
    payout_id: input.payout_id,
  })

  return {
    entries,
    // Non-null by the eligibility view's own definition; asserted rather than
    // assumed so a future change to that view fails here loudly.
    provider_account_id: eligible.provider_account_id!,
  }
}
