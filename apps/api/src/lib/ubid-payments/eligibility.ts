/**
 * Seller payment/payout eligibility (Stage 1 Payments §C).
 *
 * uBid status and provider status are different facts and are kept apart. A
 * seller with a thriving uBid store may be entirely unable to receive money
 * because the regulated provider has not finished verifying them, and the
 * system must be able to say so precisely rather than discovering it at payout
 * time.
 *
 * Everything here fails closed. Absent row, absent provider account, unknown
 * state, stale event -- all resolve to "not eligible". The only way to become
 * payout-ready is an authenticated provider event that says so.
 */

import crypto from "crypto"

export class EligibilityError extends Error {}

export const newAccountId = () => `ubspa_${crypto.randomBytes(12).toString("hex")}`

export type OnboardingState =
  | "NOT_STARTED" | "IN_PROGRESS" | "SUBMITTED" | "COMPLETED" | "REJECTED"
export type KycState =
  | "UNVERIFIED" | "PENDING" | "VERIFIED" | "REJECTED" | "RESTRICTED"

export type SellerProviderAccount = {
  id: string
  seller_id: string
  provider: string
  provider_account_id: string | null
  onboarding_state: OnboardingState
  kyc_state: KycState
  payments_enabled: boolean
  payouts_enabled: boolean
  requirements: unknown[]
  restriction_reason: string | null
  rejection_reason: string | null
  last_synced_at: string | null
  last_event_at: string | null
  last_event_id: string | null
}

export type Eligibility = {
  seller_id: string
  provider: string
  provider_account_id: string | null
  payout_ready: boolean
  payments_ready: boolean
  reason: string | null
}

/** Begin onboarding. Records intent; grants nothing. */
export const startOnboarding = async (
  knex: any,
  input: { seller_id: string; provider: string; provider_account_id?: string | null }
): Promise<SellerProviderAccount> => {
  const { rows } = await knex.raw(
    `INSERT INTO ubid_seller_provider_account
       (id, seller_id, provider, provider_account_id, onboarding_state)
     VALUES (:id, :seller, :provider, :acct, 'IN_PROGRESS')
     ON CONFLICT (seller_id, provider) DO UPDATE
       SET provider_account_id = COALESCE(ubid_seller_provider_account.provider_account_id,
                                          EXCLUDED.provider_account_id),
           updated_at = now()
     RETURNING *`,
    {
      id: newAccountId(),
      seller: input.seller_id,
      provider: input.provider,
      acct: input.provider_account_id ?? null,
    }
  )
  return rows[0]
}

export const getAccount = async (
  knex: any,
  sellerId: string,
  provider: string
): Promise<SellerProviderAccount | null> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_seller_provider_account WHERE seller_id = :s AND provider = :p`,
    { s: sellerId, p: provider }
  )
  return rows[0] ?? null
}

/**
 * The single definition of eligibility. Everything else asks this.
 *
 * An absent account is not an error and not a maybe -- it is "no".
 */
export const eligibility = async (
  knex: any,
  sellerId: string,
  provider: string
): Promise<Eligibility> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_seller_payout_eligibility WHERE seller_id = :s AND provider = :p`,
    { s: sellerId, p: provider }
  )
  const row = rows[0]

  if (!row) {
    return {
      seller_id: sellerId, provider, provider_account_id: null,
      payout_ready: false, payments_ready: false,
      reason: "seller has not begun onboarding with this provider",
    }
  }

  let reason: string | null = null
  if (!row.payout_ready) {
    if (row.onboarding_state === "REJECTED") reason = `onboarding rejected: ${row.rejection_reason ?? "no reason given"}`
    else if (row.kyc_state === "RESTRICTED") reason = `account restricted: ${row.restriction_reason ?? "no reason given"}`
    else if (row.kyc_state === "REJECTED") reason = "KYC rejected"
    else if (row.onboarding_state !== "COMPLETED") reason = `onboarding is ${row.onboarding_state}`
    else if (row.kyc_state !== "VERIFIED") reason = `KYC is ${row.kyc_state}`
    else if (!row.payouts_enabled) reason = "provider has not enabled payouts"
    else if (!row.provider_account_id) reason = "no provider account id"
    else reason = "not eligible"
  }

  return {
    seller_id: row.seller_id,
    provider: row.provider,
    provider_account_id: row.provider_account_id,
    payout_ready: Boolean(row.payout_ready),
    payments_ready: Boolean(row.payments_enabled) && row.kyc_state !== "REJECTED"
      && row.kyc_state !== "RESTRICTED" && row.onboarding_state !== "REJECTED",
    reason,
  }
}

/** Throws unless the seller may be paid out. Used at the payout boundary. */
export const assertPayoutEligible = async (
  knex: any,
  sellerId: string,
  provider: string
): Promise<Eligibility> => {
  const e = await eligibility(knex, sellerId, provider)
  if (!e.payout_ready) {
    throw new EligibilityError(
      `Seller ${sellerId} is not payout-ready with ${provider}: ${e.reason}`
    )
  }
  return e
}

export type ProviderAccountUpdate = {
  provider_account_id?: string | null
  onboarding_state?: OnboardingState
  kyc_state?: KycState
  payments_enabled?: boolean
  payouts_enabled?: boolean
  requirements?: unknown[]
  restriction_reason?: string | null
  rejection_reason?: string | null
}

/**
 * Apply a provider status event.
 *
 * Two protections, both of which exist because provider delivery is
 * at-least-once and unordered:
 *
 *   - an event OLDER than the one already applied is ignored, so a redelivered
 *     "verified" from last week cannot resurrect an account the provider has
 *     since restricted;
 *   - the same event id applied twice is a no-op.
 *
 * The account id is also pinned: once a provider account is known, an event
 * naming a different one is refused rather than silently repointing the seller
 * at somebody else's account.
 */
export const applyProviderEvent = async (
  knex: any,
  input: {
    seller_id: string
    provider: string
    event_id: string
    event_at: string
    update: ProviderAccountUpdate
  }
): Promise<{ applied: boolean; reason?: string; account: SellerProviderAccount | null }> => {
  const existing = await getAccount(knex, input.seller_id, input.provider)
  if (!existing) {
    throw new EligibilityError(
      `No ${input.provider} account for seller ${input.seller_id}; onboarding must start before status events`
    )
  }

  if (existing.last_event_id && existing.last_event_id === input.event_id) {
    return { applied: false, reason: "duplicate event", account: existing }
  }
  if (existing.last_event_at && new Date(input.event_at) < new Date(existing.last_event_at)) {
    return { applied: false, reason: "stale event", account: existing }
  }

  const incomingAccountId = input.update.provider_account_id
  if (
    incomingAccountId &&
    existing.provider_account_id &&
    incomingAccountId !== existing.provider_account_id
  ) {
    throw new EligibilityError(
      `Provider account mismatch for seller ${input.seller_id}: event names ${incomingAccountId}, account is ${existing.provider_account_id}`
    )
  }

  const next = {
    provider_account_id: incomingAccountId ?? existing.provider_account_id,
    onboarding_state: input.update.onboarding_state ?? existing.onboarding_state,
    kyc_state: input.update.kyc_state ?? existing.kyc_state,
    payments_enabled: input.update.payments_enabled ?? existing.payments_enabled,
    payouts_enabled: input.update.payouts_enabled ?? existing.payouts_enabled,
    requirements: input.update.requirements ?? existing.requirements,
    restriction_reason:
      input.update.restriction_reason !== undefined
        ? input.update.restriction_reason
        : existing.restriction_reason,
    rejection_reason:
      input.update.rejection_reason !== undefined
        ? input.update.rejection_reason
        : existing.rejection_reason,
  }

  // A refusal removes capability in the same write that records it. Leaving
  // that to the caller is how a rejected seller stays payout-ready.
  if (
    next.onboarding_state === "REJECTED" ||
    next.kyc_state === "REJECTED" ||
    next.kyc_state === "RESTRICTED"
  ) {
    next.payments_enabled = false
    next.payouts_enabled = false
  }

  const { rows } = await knex.raw(
    `UPDATE ubid_seller_provider_account
        SET provider_account_id = :acct,
            onboarding_state    = :onb,
            kyc_state           = :kyc,
            payments_enabled    = :pay,
            payouts_enabled     = :pout,
            requirements        = :req::jsonb,
            restriction_reason  = :restr,
            rejection_reason    = :rej,
            last_event_id       = :eid,
            last_event_at       = :eat,
            last_synced_at      = now(),
            updated_at          = now()
      WHERE seller_id = :s AND provider = :p
      RETURNING *`,
    {
      acct: next.provider_account_id,
      onb: next.onboarding_state,
      kyc: next.kyc_state,
      pay: next.payments_enabled,
      pout: next.payouts_enabled,
      req: JSON.stringify(next.requirements ?? []),
      restr: next.restriction_reason,
      rej: next.rejection_reason,
      eid: input.event_id,
      eat: input.event_at,
      s: input.seller_id,
      p: input.provider,
    }
  )

  return { applied: true, account: rows[0] }
}
