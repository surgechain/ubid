-- uBid marketplace ledger (ADR-008). The accounting book of record.
--
-- This table is uBid's own truth about money. It is deliberately NOT derived
-- from a payment provider: a provider tells us that money moved, it does not
-- decide which seller economically owns which peso.
--
-- Three properties make this a ledger rather than a log, and all three are
-- enforced here rather than in application code:
--
--   1. APPEND-ONLY. Rows are never updated or deleted. A mistake is corrected
--      by writing a compensating entry that references the original. The rules
--      below revoke UPDATE and DELETE so that a future bug cannot quietly
--      rewrite history.
--
--   2. IDEMPOTENT. `idempotency_key` is UNIQUE in the schema. A replayed
--      webhook, a retried workflow or a double-clicked button collides with an
--      existing row and is refused by Postgres. Uniqueness that lives in
--      application code is not uniqueness.
--
--   3. EXACT. `amount_minor` is a signed BIGINT in minor units (centavos), so
--      the accounting path contains no floating point anywhere. Credits and
--      debits share one column and one sign convention: positive credits the
--      party named by the row, negative debits them.

CREATE TABLE IF NOT EXISTS ubid_ledger_entry (
  id                  text PRIMARY KEY,

  -- What this entry is. Kinds are closed; adding one is a migration.
  kind                text NOT NULL CHECK (kind IN (
                        'ORDER_PAYMENT',    -- buyer money arriving, uBid side
                        'SELLER_GROSS',     -- a seller's economic share of it
                        'UBID_COMMISSION',  -- uBid's fee, debited from a seller
                        'SHIPPING',         -- shipping attributed to a seller
                        'REFUND',           -- money returned to the buyer
                        'CHARGEBACK',       -- money taken back by the provider
                        'ADJUSTMENT',       -- manual correction, always explained
                        'PAYOUT_PENDING',   -- balance committed to a payout
                        'PAYOUT',           -- payout settled
                        'PAYOUT_FAILED',    -- payout rejected; releases the hold
                        'PAYOUT_REVERSAL'   -- a settled payout came back
                      )),

  -- Availability is a STATE, not a separate table, and never a mutable balance
  -- column. A seller's available balance is the sum of AVAILABLE entries.
  state               text NOT NULL DEFAULT 'AVAILABLE' CHECK (state IN (
                        'PENDING',   -- earned but not yet released (hold period)
                        'AVAILABLE', -- counts toward what the seller may withdraw
                        'SETTLED',   -- left the system through a completed payout
                        'REVERSED'   -- superseded by a compensating entry
                      )),

  -- NULL seller_id means the entry belongs to uBid itself, not to a seller.
  seller_id           text,
  order_id            text,
  order_group_id      text,
  payment_id          text,
  capture_id          text,
  refund_id           text,
  payout_id           text,

  currency_code       text NOT NULL CHECK (currency_code = lower(currency_code)),

  -- Signed minor units. No floats. No NUMERIC: an integer cannot drift.
  amount_minor        bigint NOT NULL,

  -- The duplicate-money defence. Every writer must supply one, and it must be
  -- derived from the source event (capture id, refund id, payout id), never
  -- from a clock or a random value -- a random key makes replay undetectable.
  idempotency_key     text NOT NULL UNIQUE,

  -- A compensating entry points at what it compensates. Reversals are traceable
  -- in both directions without mutating the original.
  reverses_entry_id   text REFERENCES ubid_ledger_entry(id),

  -- Why. Required for ADJUSTMENT, because an unexplained adjustment is
  -- indistinguishable from an error.
  reason              text,
  metadata            jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at          timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_ledger_seller_scoped CHECK (
    kind IN ('ORDER_PAYMENT') OR seller_id IS NOT NULL
  ),
  CONSTRAINT ubid_ledger_adjustment_explained CHECK (
    kind <> 'ADJUSTMENT' OR (reason IS NOT NULL AND length(btrim(reason)) > 0)
  ),
  CONSTRAINT ubid_ledger_reversal_linked CHECK (
    kind NOT IN ('PAYOUT_REVERSAL') OR reverses_entry_id IS NOT NULL
  ),
  -- A zero-amount entry is never meaningful and usually signals a bug upstream
  -- that computed nothing and recorded it as if it were something. The one
  -- legitimate zero is a commission of zero, which we still refuse to store:
  -- absence of commission is the absence of a row.
  CONSTRAINT ubid_ledger_nonzero CHECK (amount_minor <> 0)
);

CREATE INDEX IF NOT EXISTS idx_ubid_ledger_seller_state
  ON ubid_ledger_entry (seller_id, currency_code, state);
CREATE INDEX IF NOT EXISTS idx_ubid_ledger_order
  ON ubid_ledger_entry (order_id);
CREATE INDEX IF NOT EXISTS idx_ubid_ledger_order_group
  ON ubid_ledger_entry (order_group_id);
CREATE INDEX IF NOT EXISTS idx_ubid_ledger_capture
  ON ubid_ledger_entry (capture_id);

-- Append-only, enforced by the database.
--
-- A rule that rewrites UPDATE/DELETE to NOTHING would make them silently
-- succeed, which is worse than allowing them: callers would believe the write
-- landed. These raise instead, so a mutation attempt is loud and testable.
CREATE OR REPLACE FUNCTION ubid_ledger_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION
    'ubid_ledger_entry is append-only: % on %. Write a compensating entry instead.',
    TG_OP, OLD.id
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_ledger_no_update ON ubid_ledger_entry;
CREATE TRIGGER ubid_ledger_no_update
  BEFORE UPDATE ON ubid_ledger_entry
  FOR EACH ROW EXECUTE FUNCTION ubid_ledger_immutable();

DROP TRIGGER IF EXISTS ubid_ledger_no_delete ON ubid_ledger_entry;
CREATE TRIGGER ubid_ledger_no_delete
  BEFORE DELETE ON ubid_ledger_entry
  FOR EACH ROW EXECUTE FUNCTION ubid_ledger_immutable();

-- Seller balance is DERIVED. There is no balance column to disagree with the
-- entries, and nothing to edit by hand.
CREATE OR REPLACE VIEW ubid_seller_balance AS
SELECT
  seller_id,
  currency_code,
  SUM(amount_minor) FILTER (WHERE state = 'AVAILABLE')            AS available_minor,
  SUM(amount_minor) FILTER (WHERE state = 'PENDING')              AS pending_minor,
  SUM(amount_minor) FILTER (WHERE state IN ('AVAILABLE','PENDING')) AS balance_minor,
  SUM(amount_minor)                                               AS lifetime_minor,
  COUNT(*)                                                        AS entry_count
FROM ubid_ledger_entry
WHERE seller_id IS NOT NULL
GROUP BY seller_id, currency_code;
