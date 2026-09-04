-- Seller payment/payout eligibility with a provider (Stage 1 Payments, §C).
--
-- Deliberately SEPARATE from a seller's uBid status. A seller can be perfectly
-- good on uBid -- store open, products live, orders flowing -- and still be
-- unable to receive money because the regulated provider has not finished
-- verifying them. Collapsing those two ideas into one status is how a
-- marketplace ends up with a ledger full of balances it cannot settle.
--
-- Nothing here is a secret. The provider's account identifier is not sensitive;
-- API keys and callback tokens live in environment configuration and must never
-- be written to a seller row.

CREATE TABLE IF NOT EXISTS ubid_seller_provider_account (
  id                    text PRIMARY KEY,
  seller_id             text NOT NULL,
  provider              text NOT NULL,

  -- The provider's own id for this sub-account. Null until creation succeeds:
  -- a row may exist to record that onboarding has *started*.
  provider_account_id   text,

  onboarding_state      text NOT NULL DEFAULT 'NOT_STARTED' CHECK (onboarding_state IN (
                          'NOT_STARTED',
                          'IN_PROGRESS',   -- created with the provider, awaiting the seller
                          'SUBMITTED',     -- seller finished; provider is reviewing
                          'COMPLETED',
                          'REJECTED'
                        )),

  kyc_state             text NOT NULL DEFAULT 'UNVERIFIED' CHECK (kyc_state IN (
                          'UNVERIFIED',
                          'PENDING',
                          'VERIFIED',
                          'REJECTED',
                          'RESTRICTED'     -- was verified; provider has since limited it
                        )),

  -- Two independent capabilities, because providers grant them independently:
  -- a sub-account may accept payments long before it may be paid out.
  payments_enabled      boolean NOT NULL DEFAULT false,
  payouts_enabled       boolean NOT NULL DEFAULT false,

  -- What the provider says is still outstanding, and why it refused. Stored so
  -- a seller can be told what to fix rather than just "not eligible".
  requirements          jsonb NOT NULL DEFAULT '[]'::jsonb,
  restriction_reason    text,
  rejection_reason      text,

  -- Provenance of the last state change. `last_event_at` is the PROVIDER's
  -- timestamp, not ours, and is what makes a stale replay detectable: an event
  -- older than the one already applied must not move state backwards.
  last_synced_at        timestamptz,
  last_event_at         timestamptz,
  last_event_id         text,

  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),

  -- One account per seller per provider. A second row would make "is this
  -- seller eligible" ambiguous, and ambiguity in an eligibility check resolves
  -- in whichever direction the query happens to sort.
  CONSTRAINT ubid_spa_unique_seller_provider UNIQUE (seller_id, provider),

  -- Capabilities cannot be enabled while the provider has rejected or
  -- restricted the account. Enforced here so no code path can grant them.
  CONSTRAINT ubid_spa_no_capability_when_refused CHECK (
    (kyc_state NOT IN ('REJECTED', 'RESTRICTED') AND onboarding_state <> 'REJECTED')
    OR (payments_enabled = false AND payouts_enabled = false)
  ),
  -- Payouts require completed onboarding AND verified KYC. Payments are
  -- deliberately allowed to be enabled earlier, which is why this constraint
  -- names only payouts.
  CONSTRAINT ubid_spa_payouts_need_verification CHECK (
    payouts_enabled = false
    OR (onboarding_state = 'COMPLETED' AND kyc_state = 'VERIFIED')
  ),
  -- A capability without a provider account id is meaningless: there would be
  -- nowhere to send the money.
  CONSTRAINT ubid_spa_capability_needs_account CHECK (
    (payments_enabled = false AND payouts_enabled = false)
    OR provider_account_id IS NOT NULL
  ),
  CONSTRAINT ubid_spa_rejection_explained CHECK (
    onboarding_state <> 'REJECTED' OR rejection_reason IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS idx_ubid_spa_seller ON ubid_seller_provider_account (seller_id);
CREATE INDEX IF NOT EXISTS idx_ubid_spa_provider_account
  ON ubid_seller_provider_account (provider, provider_account_id);

-- The one question the rest of the system asks. Expressed once, as a view, so
-- no caller can assemble its own slightly different definition of "eligible".
CREATE OR REPLACE VIEW ubid_seller_payout_eligibility AS
SELECT
  seller_id,
  provider,
  provider_account_id,
  (
    payouts_enabled
    AND onboarding_state = 'COMPLETED'
    AND kyc_state = 'VERIFIED'
    AND provider_account_id IS NOT NULL
  ) AS payout_ready,
  onboarding_state,
  kyc_state,
  payments_enabled,
  payouts_enabled,
  restriction_reason,
  rejection_reason
FROM ubid_seller_provider_account;
