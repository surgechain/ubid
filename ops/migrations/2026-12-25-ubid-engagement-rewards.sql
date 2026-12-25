-- uBid engagement Phase 2: prize table, spins, check-in streaks.
--
-- Three rules from the build plan are enforced here in DDL rather than in
-- application code, because each is the kind of thing a later code path would
-- quietly get wrong:
--
--   1. ODDS ARE PUBLISHED AND SUM TO EXACTLY 100%. Hidden odds are the part of
--      a prize wheel that regulators treat as deceptive. A deferred constraint
--      trigger refuses any wheel whose published odds do not total 1,000,000
--      ppm, so a wheel cannot be switched on with odds that do not add up.
--   2. ONE SPIN PER ACCOUNT PER PERIOD. A unique index on (customer_id,
--      period_key), not an application check — the check loses a race, the
--      index does not.
--   3. NO PURCHASE IS REQUIRED TO SPIN. There is deliberately no order_id, no
--      minimum-spend and no payment reference anywhere on a spin. A spin that
--      could be bought is the mechanic the plan refuses outright, and the
--      schema makes it unrepresentable rather than merely unimplemented.

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────
-- The prize table. Odds in parts-per-million so they are exact integers.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_engagement_prize (
  id              text PRIMARY KEY,
  wheel_key       text NOT NULL,
  label           text NOT NULL,
  -- Probability in ppm. Integer, because a float odds table cannot be shown to
  -- add up and cannot be audited after the fact.
  weight_ppm      integer NOT NULL,
  -- Exactly one payout shape per prize.
  prize_type      text NOT NULL,
  credit_minor    bigint,
  currency_code   text,
  promotion_code  text,
  created_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_ep_type_ck CHECK (prize_type IN ('CREDIT','COUPON','NOTHING')),
  CONSTRAINT ubid_ep_weight_ck CHECK (weight_ppm > 0 AND weight_ppm <= 1000000),
  CONSTRAINT ubid_ep_label_ck CHECK (length(btrim(label)) > 0),
  -- A CREDIT prize needs a real amount and currency; a COUPON needs a real
  -- promotion; NOTHING must carry neither. A prize that says "credit" and
  -- grants nothing is the dishonest case.
  CONSTRAINT ubid_ep_payout_ck CHECK (
    (prize_type = 'CREDIT'  AND credit_minor > 0 AND currency_code IS NOT NULL AND promotion_code IS NULL)
 OR (prize_type = 'COUPON'  AND promotion_code IS NOT NULL AND credit_minor IS NULL)
 OR (prize_type = 'NOTHING' AND credit_minor IS NULL AND promotion_code IS NULL)
  ),
  CONSTRAINT ubid_ep_currency_ck CHECK (
    currency_code IS NULL OR (currency_code = lower(currency_code) AND length(currency_code) = 3)
  )
);

CREATE INDEX IF NOT EXISTS ubid_ep_wheel_idx ON ubid_engagement_prize (wheel_key);

-- 🔑 Odds must total exactly 100%. DEFERRED, so a wheel is built in one
-- transaction and judged once at commit rather than rejecting the first row.
CREATE OR REPLACE FUNCTION ubid_engagement_odds_total() RETURNS trigger AS $$
DECLARE
  wheel text;
  total bigint;
BEGIN
  wheel := COALESCE(NEW.wheel_key, OLD.wheel_key);
  SELECT COALESCE(sum(weight_ppm), 0) INTO total
    FROM ubid_engagement_prize WHERE wheel_key = wheel;
  -- An empty wheel is allowed: that is a wheel being deleted, not a wheel with
  -- broken odds.
  IF total <> 0 AND total <> 1000000 THEN
    RAISE EXCEPTION
      'wheel % publishes odds totalling % ppm, not 1000000. Published odds must sum to exactly 100%%.',
      wheel, total
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_engagement_odds_total_ck ON ubid_engagement_prize;
CREATE CONSTRAINT TRIGGER ubid_engagement_odds_total_ck
  AFTER INSERT OR UPDATE OR DELETE ON ubid_engagement_prize
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ubid_engagement_odds_total();

-- ─────────────────────────────────────────────────────────────────────────
-- Spins. The outcome is decided and recorded by the SERVER.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_engagement_spin (
  id             text PRIMARY KEY,
  customer_id    text NOT NULL,
  wheel_key      text NOT NULL,
  -- The period this spin consumed, e.g. 'welcome' or '2026-12-25'.
  period_key     text NOT NULL,
  prize_id       text NOT NULL REFERENCES ubid_engagement_prize(id),
  -- The roll and the odds AS THEY STOOD, so an outcome stays auditable after
  -- the prize table changes. Without this, "the odds were different then" is
  -- unfalsifiable.
  roll_ppm       integer NOT NULL,
  odds_snapshot  jsonb NOT NULL,
  -- Rate-limit evidence. Recorded to enforce caps, not to profile anyone.
  device_hash    text,
  ip_hash        text,
  created_at     timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_es_roll_ck CHECK (roll_ppm >= 0 AND roll_ppm < 1000000)
);

-- 🔑 One spin per account per period. The index decides, not a code path.
CREATE UNIQUE INDEX IF NOT EXISTS ubid_es_one_per_period_uk
  ON ubid_engagement_spin (customer_id, wheel_key, period_key);

CREATE INDEX IF NOT EXISTS ubid_es_device_idx ON ubid_engagement_spin (device_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS ubid_es_ip_idx     ON ubid_engagement_spin (ip_hash, created_at DESC);

-- A spin is a record of what happened. Like the ledger, it is not editable.
CREATE OR REPLACE FUNCTION ubid_engagement_spin_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ubid_engagement_spin is append-only: % on %.', TG_OP, OLD.id
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_engagement_spin_no_update ON ubid_engagement_spin;
CREATE TRIGGER ubid_engagement_spin_no_update
  BEFORE UPDATE OR DELETE ON ubid_engagement_spin
  FOR EACH ROW EXECUTE FUNCTION ubid_engagement_spin_immutable();

-- ─────────────────────────────────────────────────────────────────────────
-- Check-in streaks. One per customer per local day.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_engagement_checkin (
  id           text PRIMARY KEY,
  customer_id  text NOT NULL,
  -- The calendar day consumed, as a date in the market's timezone. A timestamp
  -- would let two check-ins land on one day across a timezone boundary.
  day_key      date NOT NULL,
  -- Which day of the streak this was, 1..7. Derived by the server from the
  -- previous check-in, never supplied by the client.
  streak_day   integer NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_ec_streak_ck CHECK (streak_day >= 1 AND streak_day <= 7)
);

CREATE UNIQUE INDEX IF NOT EXISTS ubid_ec_one_per_day_uk
  ON ubid_engagement_checkin (customer_id, day_key);

COMMIT;
