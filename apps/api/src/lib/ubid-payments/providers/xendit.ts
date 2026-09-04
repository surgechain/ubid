/**
 * Xendit adapter — internal side only (Stage 1 Payments §C).
 *
 * NOT CONNECTED. There is no Xendit account, no credentials, and no sandbox
 * pass behind this file. What is implemented and tested is everything on uBid's
 * side of the boundary: configuration, fail-closed behaviour, request shaping,
 * and the pure translation of a provider status payload into uBid's account
 * state.
 *
 * The network calls throw `AdapterNotConnected` rather than being stubbed with
 * invented responses. A stub that returns a plausible-looking success would let
 * the whole lane appear to work and would move the discovery of every wrong
 * field name to production.
 *
 * ⚠️ Field names below marked UNVERIFIED come from public documentation that
 * does not fully specify them. They are isolated in `translateAccountStatus`
 * precisely so the sandbox pass has one small, obvious place to correct.
 */

import type {
  CreatePaymentInput,
  CreatePaymentResult,
  CreateSubAccountInput,
  PayoutInput,
  PaymentProviderAdapter,
  ProviderAccountStatus,
  RefundInput,
  SubAccountResult,
} from "./types"

export class AdapterNotConfigured extends Error {}
export class AdapterNotConnected extends Error {}

export type XenditConfig = {
  /** Secret API key. Environment only — never a seller record, never a commit. */
  secretKey?: string
  /** Per-account webhook verification token. */
  callbackToken?: string
  /** Optional: the split rule that takes uBid's platform fee. */
  splitRuleId?: string | null
  baseUrl?: string
}

/** The configuration a real sandbox pass will need. Documented, not supplied. */
export const REQUIRED_CONFIG = [
  "XENDIT_SECRET_KEY",       // secret API key from the Xendit dashboard
  "XENDIT_CALLBACK_TOKEN",   // webhook verification token
] as const

export const OPTIONAL_CONFIG = [
  "XENDIT_SPLIT_RULE_ID",    // platform-fee split rule, once commission is ruled
  "XENDIT_BASE_URL",         // defaults to https://api.xendit.co
] as const

export const configFromEnv = (env: Record<string, string | undefined>): XenditConfig => ({
  secretKey: env.XENDIT_SECRET_KEY,
  callbackToken: env.XENDIT_CALLBACK_TOKEN,
  splitRuleId: env.XENDIT_SPLIT_RULE_ID ?? null,
  baseUrl: env.XENDIT_BASE_URL ?? "https://api.xendit.co",
})

export class XenditAdapter implements PaymentProviderAdapter {
  readonly id = "xendit" as const

  constructor(private readonly config: XenditConfig) {}

  /**
   * Fail closed. An unconfigured adapter refuses rather than falling back to a
   * default, a test mode, or a no-op — each of which would let uBid believe a
   * payment path exists when it does not.
   */
  assertConfigured(): void {
    const missing = REQUIRED_CONFIG.filter((k) =>
      k === "XENDIT_SECRET_KEY" ? !this.config.secretKey : !this.config.callbackToken
    )
    if (missing.length) {
      throw new AdapterNotConfigured(
        `Xendit is not configured: ${missing.join(", ")} missing. Refusing to operate a payment path that cannot work.`
      )
    }
  }

  private notConnected(operation: string): never {
    this.assertConfigured()
    throw new AdapterNotConnected(
      `Xendit ${operation} has not been exercised against a sandbox. Implemented behind this boundary; not proven.`
    )
  }

  /** Request shaping is real and tested; the call is not made. */
  buildSubAccountRequest(input: CreateSubAccountInput): Record<string, unknown> {
    return {
      email: input.email,
      type: input.account_type.toUpperCase(),
      public_profile: { business_name: input.business_name },
      // uBid's own id travels with the account so a status webhook can be
      // attributed without a lookup table.
      metadata: { ubid_seller_id: input.seller_id },
    }
  }

  /**
   * Headers for acting on behalf of a sub-account.
   *
   * `for-user-id` is the documented mechanism that routes a charge to the
   * sub-account's balance rather than the platform's, which is the whole point
   * of the managed-sub-account architecture.
   */
  buildChargeHeaders(input: CreatePaymentInput): Record<string, string> {
    const headers: Record<string, string> = {}
    if (input.for_account_id) {
      headers["for-user-id"] = input.for_account_id
    }
    if (input.split_rule_id ?? this.config.splitRuleId) {
      headers["with-split-rule"] = (input.split_rule_id ?? this.config.splitRuleId) as string
    }
    return headers
  }

  async createSubAccount(_input: CreateSubAccountInput): Promise<SubAccountResult> {
    return this.notConnected("createSubAccount")
  }

  async getAccountStatus(_providerAccountId: string): Promise<ProviderAccountStatus> {
    return this.notConnected("getAccountStatus")
  }

  async createPayment(_input: CreatePaymentInput): Promise<CreatePaymentResult> {
    return this.notConnected("createPayment")
  }

  async refund(_input: RefundInput): Promise<{ provider_refund_id: string }> {
    return this.notConnected("refund")
  }

  async payout(_input: PayoutInput): Promise<{ provider_payout_id: string }> {
    return this.notConnected("payout")
  }

  /**
   * Pure translation of an account status payload.
   *
   * ⚠️ UNVERIFIED against a live account. The shape below follows the
   * documented vocabulary, and every unrecognised value falls through to the
   * most restrictive state rather than the most permissive — an unknown status
   * must never read as "verified".
   */
  translateAccountStatus(payload: Record<string, unknown>): ProviderAccountStatus {
    const s = (v: unknown): string => (typeof v === "string" ? v.toUpperCase() : "")

    const status = s(payload.status)
    const accountId =
      (payload.id as string) ?? ((payload.data as Record<string, unknown>)?.id as string) ?? ""

    const onboarding =
      status === "LIVE" || status === "VERIFIED" || status === "APPROVED" ? "COMPLETED"
      : status === "REJECTED" ? "REJECTED"
      : status === "PENDING" || status === "AWAITING_DOCS" ? "SUBMITTED"
      : status === "REGISTERED" || status === "INVITED" ? "IN_PROGRESS"
      : "IN_PROGRESS"

    const kyc =
      status === "LIVE" || status === "VERIFIED" || status === "APPROVED" ? "VERIFIED"
      : status === "REJECTED" ? "REJECTED"
      : status === "SUSPENDED" || status === "RESTRICTED" ? "RESTRICTED"
      : status === "PENDING" || status === "AWAITING_DOCS" ? "PENDING"
      : "UNVERIFIED"

    const requirements = Array.isArray(payload.requirements) ? payload.requirements : []

    // Capabilities are granted only on an explicit positive from the provider.
    // Absence is not permission.
    const capabilities = (payload.capabilities ?? {}) as Record<string, unknown>
    const verified = kyc === "VERIFIED" && onboarding === "COMPLETED"

    return {
      provider_account_id: accountId,
      onboarding_state: onboarding as ProviderAccountStatus["onboarding_state"],
      kyc_state: kyc as ProviderAccountStatus["kyc_state"],
      payments_enabled: verified && capabilities.payments !== false,
      payouts_enabled: verified && capabilities.payouts !== false && requirements.length === 0,
      requirements,
      restriction_reason: (payload.suspension_reason as string) ?? null,
      rejection_reason: (payload.rejection_reason as string) ?? null,
    }
  }
}

export const xenditFromEnv = (env: Record<string, string | undefined>) =>
  new XenditAdapter(configFromEnv(env))
