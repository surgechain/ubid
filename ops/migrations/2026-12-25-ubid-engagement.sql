-- uBid engagement: events, rewards ledger, feature flags.
--
-- Three conventions are carried over from the money core, for the same reasons:
--
--   * the rewards ledger is APPEND-ONLY and enforced by the database, not by
--     application code a future path can forget;
--   * a grant is IDEMPOTENT by a UNIQUE constraint, never by an application
--     check — a replayed spin or check-in must not pay twice;
--   * credit is a signed INTEGER in centavos end to end. A float reward is a
--     balance nobody can reconcile, and this balance will eventually be spent
--     against real money.
--
-- The design rule this schema exists to enforce: scarcity and timers read REAL
-- data. There is deliberately no column anywhere here for a "viewer count", a
-- "sold count" or a countdown. Those are READ from orders, carts, inventory and
-- a deal's own ends_at. A stored one could drift from the truth, and a stored
-- one is what a fabricated one looks like.

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────
-- Feature flags. Per feature, so one can be killed without touching the rest.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_engagement_flag (
  key          text PRIMARY KEY,
  enabled      boolean NOT NULL DEFAULT false,
  -- Thresholds live beside the flag so a surface has one place to ask.
  config       jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at   timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_ef_key_ck CHECK (key = lower(btrim(key)) AND length(key) > 0)
);

-- Default OFF. A feature nobody has ruled on must not appear to a buyer.
INSERT INTO ubid_engagement_flag (key, enabled, config) VALUES
  ('low_stock_badge',    false, '{"threshold": 5}'::jsonb),
  ('social_proof',       false, '{"min_sold_24h": 3, "min_carts": 3}'::jsonb),
  ('deal_countdown',     false, '{}'::jsonb),
  ('deals_ending_shelf', false, '{"window_hours": 48, "limit": 12}'::jsonb),
  ('cart_nudges',        false, '{}'::jsonb),
  ('welcome_wheel',      false, '{}'::jsonb),
  ('checkin_streak',     false, '{}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- ─────────────────────────────────────────────────────────────────────────
-- Events. Feeds missions, shelves and later recommendations.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_engagement_event (
  id           bigserial PRIMARY KEY,
  -- Null for an anonymous visitor: a view still counts toward a shelf even
  -- when nobody is logged in, and inventing an id would corrupt per-user caps.
  customer_id  text,
  session_ref  text,
  type         text NOT NULL,
  ref_type     text,
  ref_id       text,
  metadata     jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_ee_type_ck CHECK (type IN (
    'PRODUCT_VIEW','ADD_TO_CART','CHECKIN','SPIN','MISSION_PROGRESS','WISHLIST_ADD'
  )),
  -- An event with neither a customer nor a session cannot be attributed, capped
  -- or de-duplicated, so it is refused rather than stored as noise.
  CONSTRAINT ubid_ee_actor_ck CHECK (customer_id IS NOT NULL OR session_ref IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS ubid_ee_type_time_idx ON ubid_engagement_event (type, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ubid_ee_customer_idx  ON ubid_engagement_event (customer_id, type, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ubid_ee_ref_idx       ON ubid_engagement_event (ref_type, ref_id, occurred_at DESC);

-- ─────────────────────────────────────────────────────────────────────────
-- Rewards ledger. Balance is DERIVED; there is no balance column to disagree
-- with the entries, exactly as in the seller money core.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_engagement_ledger_entry (
  id               text PRIMARY KEY,
  customer_id      text NOT NULL,
  -- Signed minor units. A debit is negative; nothing is ever edited.
  amount_minor     bigint NOT NULL,
  currency_code    text NOT NULL,
  entry_type       text NOT NULL,
  reason           text,
  -- A replayed grant collides here rather than paying twice. This is the
  -- whole idempotency mechanism: a DDL constraint, never an application check.
  idempotency_key  text NOT NULL UNIQUE,
  ref_type         text,
  ref_id           text,
  created_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_ele_type_ck CHECK (entry_type IN (
    'SPIN_REWARD','CHECKIN_REWARD','MISSION_REWARD','REFERRAL_REWARD','SPEND','EXPIRY','ADJUSTMENT'
  )),
  CONSTRAINT ubid_ele_currency_ck CHECK (currency_code = lower(currency_code) AND length(currency_code) = 3),
  -- Zero is not a reward. "Granted nothing" and "granted an amount" are
  -- different claims, and a zero row would make the second look like the first.
  CONSTRAINT ubid_ele_nonzero_ck CHECK (amount_minor <> 0),
  -- A grant credits; a spend debits. Mixing the sign and the type is how a
  -- balance quietly becomes wrong.
  CONSTRAINT ubid_ele_sign_ck CHECK (
    (entry_type IN ('SPIN_REWARD','CHECKIN_REWARD','MISSION_REWARD','REFERRAL_REWARD') AND amount_minor > 0)
    OR (entry_type IN ('SPEND','EXPIRY') AND amount_minor < 0)
    OR entry_type = 'ADJUSTMENT'
  )
);

CREATE INDEX IF NOT EXISTS ubid_ele_customer_idx ON ubid_engagement_ledger_entry (customer_id, created_at DESC);

-- Append-only, enforced by the database. These RAISE rather than rewriting the
-- statement to NOTHING: a silent success would leave a caller believing the
-- write landed, which is worse than refusing it.
CREATE OR REPLACE FUNCTION ubid_engagement_ledger_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION
    'ubid_engagement_ledger_entry is append-only: % on %. Write a compensating entry instead.',
    TG_OP, OLD.id
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_engagement_ledger_no_update ON ubid_engagement_ledger_entry;
CREATE TRIGGER ubid_engagement_ledger_no_update
  BEFORE UPDATE ON ubid_engagement_ledger_entry
  FOR EACH ROW EXECUTE FUNCTION ubid_engagement_ledger_immutable();

DROP TRIGGER IF EXISTS ubid_engagement_ledger_no_delete ON ubid_engagement_ledger_entry;
CREATE TRIGGER ubid_engagement_ledger_no_delete
  BEFORE DELETE ON ubid_engagement_ledger_entry
  FOR EACH ROW EXECUTE FUNCTION ubid_engagement_ledger_immutable();

-- A derived balance, so no column can disagree with the entries.
CREATE OR REPLACE VIEW ubid_engagement_balance AS
  SELECT customer_id,
         currency_code,
         sum(amount_minor)::bigint AS balance_minor,
         count(*)::int             AS entry_count,
         max(created_at)           AS last_entry_at
    FROM ubid_engagement_ledger_entry
   GROUP BY customer_id, currency_code;

COMMIT;
