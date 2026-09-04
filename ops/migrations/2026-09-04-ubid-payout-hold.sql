-- Configurable seller payout hold (owner ruling: hold duration stays
-- configurable for now).
--
-- The obvious implementation — write entries PENDING, then UPDATE them to
-- AVAILABLE when the hold expires — is impossible here, and deliberately so:
-- ubid_ledger_entry is append-only and its triggers raise on UPDATE. Releasing
-- a hold by mutation would mean either weakening that guarantee or writing a
-- second compensating entry for every single sale, doubling the journal for
-- something that is not an economic event at all.
--
-- So availability becomes a function of TIME rather than a state transition.
-- An entry carries `available_at`; the balance view treats it as available once
-- that moment has passed. Nothing is ever rewritten, the hold expires on its
-- own, and changing the configured duration affects only entries written
-- afterwards — a past sale's terms cannot be retroactively altered by an
-- environment variable.

ALTER TABLE ubid_ledger_entry
  ADD COLUMN IF NOT EXISTS available_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_ubid_ledger_available_at
  ON ubid_ledger_entry (available_at) WHERE state = 'PENDING';

-- A PENDING entry must say when it becomes available, or it would be held
-- forever with nothing recording why.
ALTER TABLE ubid_ledger_entry
  DROP CONSTRAINT IF EXISTS ubid_ledger_pending_has_release;
ALTER TABLE ubid_ledger_entry
  ADD CONSTRAINT ubid_ledger_pending_has_release CHECK (
    state <> 'PENDING' OR available_at IS NOT NULL
  );

-- Balance, with the hold applied. `available_minor` now means "withdrawable
-- right now", which is the only meaning a payout check can safely use.
CREATE OR REPLACE VIEW ubid_seller_balance AS
SELECT
  seller_id,
  currency_code,
  SUM(amount_minor) FILTER (
    WHERE state = 'AVAILABLE'
       OR (state = 'PENDING' AND available_at IS NOT NULL AND available_at <= now())
  ) AS available_minor,
  SUM(amount_minor) FILTER (
    WHERE state = 'PENDING' AND (available_at IS NULL OR available_at > now())
  ) AS pending_minor,
  SUM(amount_minor) FILTER (WHERE state IN ('AVAILABLE', 'PENDING')) AS balance_minor,
  SUM(amount_minor) AS lifetime_minor,
  COUNT(*) AS entry_count
FROM ubid_ledger_entry
WHERE seller_id IS NOT NULL
GROUP BY seller_id, currency_code;
