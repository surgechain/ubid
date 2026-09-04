/**
 * The provider adapter boundary (Stage 1 Payments §C, ADR-009 §3.1).
 *
 * Everything provider-shaped lives behind this interface. uBid's ledger, its
 * eligibility model and its posting worker all speak these types and never see
 * a provider payload, which is what makes the provider choice reversible.
 *
 * ⚠️ UNRESOLVED, deliberately. Several concrete details cannot be settled from
 * public documentation and must come from a real sandbox pass:
 *   - the exact request/response field names for sub-account creation
 *   - which fields a KYC status event carries, and its timestamp field
 *   - whether payout status arrives as its own event type or a status change
 *   - the precise split-rule behaviour on a refunded split payment
 * They are marked at each method rather than guessed at. An adapter that
 * invents provider responses would pass its own tests and fail in sandbox.
 */

export type ProviderId = "xendit" | "paymongo"

export type CreateSubAccountInput = {
  seller_id: string
  email: string
  business_name: string
  /** "managed" keeps the balance with the provider, which is the ruled shape. */
  account_type: "managed" | "owned"
}

export type SubAccountResult = {
  provider_account_id: string
  onboarding_url?: string | null
}

export type ProviderAccountStatus = {
  provider_account_id: string
  onboarding_state: "NOT_STARTED" | "IN_PROGRESS" | "SUBMITTED" | "COMPLETED" | "REJECTED"
  kyc_state: "UNVERIFIED" | "PENDING" | "VERIFIED" | "REJECTED" | "RESTRICTED"
  payments_enabled: boolean
  payouts_enabled: boolean
  requirements: unknown[]
  restriction_reason?: string | null
  rejection_reason?: string | null
}

export type CreatePaymentInput = {
  /** uBid's own ids, echoed back on the webhook so the event can be attributed. */
  metadata: {
    ubid_payment_id: string
    ubid_order_group_id?: string | null
  }
  amount_minor: number
  currency_code: string
  /** Charge on behalf of this sub-account, where the model supports it. */
  for_account_id?: string | null
  split_rule_id?: string | null
}

export type CreatePaymentResult = {
  provider_payment_id: string
  /**
   * Where to send the buyer. Carries no authority: a browser arriving back from
   * this URL proves nothing about whether money moved.
   */
  redirect_url?: string | null
}

export type RefundInput = {
  provider_payment_id: string
  amount_minor: number
  currency_code: string
  idempotency_key: string
}

export type PayoutInput = {
  provider_account_id: string
  amount_minor: number
  currency_code: string
  idempotency_key: string
}

/**
 * What uBid needs from any payment provider. Implementations translate; they
 * never decide economics.
 */
export interface PaymentProviderAdapter {
  readonly id: ProviderId

  /** Throws if the adapter is not configured. Never silently degrades. */
  assertConfigured(): void

  createSubAccount(input: CreateSubAccountInput): Promise<SubAccountResult>
  getAccountStatus(providerAccountId: string): Promise<ProviderAccountStatus>
  createPayment(input: CreatePaymentInput): Promise<CreatePaymentResult>
  refund(input: RefundInput): Promise<{ provider_refund_id: string }>
  payout(input: PayoutInput): Promise<{ provider_payout_id: string }>

  /** Pure: provider status payload -> uBid account status. */
  translateAccountStatus(payload: Record<string, unknown>): ProviderAccountStatus
}
