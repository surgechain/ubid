-- uBid engagement Phase 3: missions.
--
-- Missions are small daily tasks that pay a small credit: "browse 5 items",
-- "add 1 to your wishlist", "review an order", "complete your profile". Three
-- properties decide whether the mechanic is honest, and all three are enforced
-- here in DDL rather than in application code a second code path could forget:
--
--   1. PROGRESS IS NEVER STORED AS A COUNTER THE CLIENT CAN MOVE. There is
--      deliberately no `progress` column anywhere below. Progress is COUNTED at
--      request time from `ubid_engagement_event` rows and from real order,
--      review, customer and address state. A stored counter is the one thing a
--      client could inflate, and a stored counter is also what an inflated one
--      looks like. What a claim does record is `progress_count`: the number the
--      server counted at the moment it paid, kept as evidence, never as input.
--
--   2. A MISSION PAYS ONCE PER PERIOD. A unique index on
--      (customer_id, mission_key, period_key) — not an application check, which
--      loses the race. `period_key` is the PH calendar date for a daily mission
--      and the literal 'once' for a one-time one, so tomorrow is a different
--      key and the same mission can pay again tomorrow.
--
--   3. THE DAILY CAP CANNOT BE EXCEEDED BY PARALLEL REQUESTS. The cap is a
--      CHECK constraint on a running per-day total row, incremented in the same
--      single statement that writes the claim. Concurrent claimers serialise on
--      that row's lock and the constraint is evaluated after the increment, so
--      the second of two simultaneous claims that would break the cap aborts
--      the whole statement — claim row included. An application-side
--      "SELECT sum(...) THEN INSERT" reads a stale snapshot and pays twice.
--
-- Money is integer centavos end to end, as everywhere else in the ledger.

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────
-- The feature flag. Default OFF, like every other engagement feature: a
-- mechanic nobody has ruled on must not pay anybody. `daily_cap_minor` is the
-- configurable cap this migration's constraint enforces.
-- ─────────────────────────────────────────────────────────────────────────
INSERT INTO ubid_engagement_flag (key, enabled, config) VALUES
  ('missions', false, '{"daily_cap_minor": 1000}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- ─────────────────────────────────────────────────────────────────────────
-- The mission catalogue. Reward sizes are config, not code.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_mission (
  key            text PRIMARY KEY,
  title          text NOT NULL,
  -- How many real rows the server must COUNT before this pays. The counting
  -- query lives in lib/ubid-missions/progress.ts, one per key.
  target_count   integer NOT NULL,
  reward_minor   bigint NOT NULL,
  currency_code  text NOT NULL,
  -- 'DAY'  — claimable again every PH calendar day.
  -- 'ONCE' — claimable a single time ever. "Complete your profile" is a state,
  --          not an activity: paying for it daily would pay for doing nothing.
  period         text NOT NULL,
  enabled        boolean NOT NULL DEFAULT false,
  sort_order     integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_mi_key_ck      CHECK (key = lower(btrim(key)) AND length(key) > 0),
  CONSTRAINT ubid_mi_title_ck    CHECK (length(btrim(title)) > 0),
  CONSTRAINT ubid_mi_target_ck   CHECK (target_count >= 1),
  -- Zero is not a reward. A mission that pays nothing is a mission that should
  -- not be listed, not one that should be listed and pay nothing.
  CONSTRAINT ubid_mi_reward_ck   CHECK (reward_minor > 0),
  CONSTRAINT ubid_mi_currency_ck CHECK (currency_code = lower(currency_code) AND length(currency_code) = 3),
  CONSTRAINT ubid_mi_period_ck   CHECK (period IN ('DAY','ONCE'))
);

-- The four missions from the build plan, plus the add-to-cart one, which reads
-- the ADD_TO_CART events the engine already records.
INSERT INTO ubid_mission (key, title, target_count, reward_minor, currency_code, period, enabled, sort_order) VALUES
  ('browse_5',         'Browse 5 items',              5,  50, 'php', 'DAY',  true, 10),
  ('cart_1',           'Add something to your cart',  1,  50, 'php', 'DAY',  true, 20),
  ('wishlist_1',       'Add 1 item to your wishlist', 1,  50, 'php', 'DAY',  true, 30),
  ('review_order',     'Review an order you received',1, 200, 'php', 'DAY',  true, 40),
  ('profile_complete', 'Complete your profile',       1, 300, 'php', 'ONCE', true, 50)
ON CONFLICT (key) DO NOTHING;

-- ─────────────────────────────────────────────────────────────────────────
-- Claims. One row per (customer, mission, period); append-only.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_mission_claim (
  id              text PRIMARY KEY,
  customer_id     text NOT NULL,
  mission_key     text NOT NULL REFERENCES ubid_mission(key),
  -- The period this claim CONSUMED: a PH calendar date ('2026-12-25') for a
  -- daily mission, 'once' for a one-time one. Text rather than date because
  -- those two shapes are the same fact — "which repeat of this mission" — and
  -- splitting them into two nullable columns would let a row mean neither.
  period_key      text NOT NULL,
  -- The PH calendar day whose CAP this claim consumed. Distinct from
  -- period_key: a 'once' mission still spends today's cap, and without this
  -- column the day a one-time claim landed on would be unrecoverable.
  day_key         date NOT NULL,
  reward_minor    bigint NOT NULL,
  currency_code   text NOT NULL,
  -- Evidence, not input: what the server counted when it decided to pay.
  progress_count  integer NOT NULL,
  -- The ledger row this claim paid, by key. Same shape on both sides, so a
  -- claim and its payment can be matched without a join table.
  idempotency_key text NOT NULL UNIQUE,
  created_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_mc_reward_ck   CHECK (reward_minor > 0),
  CONSTRAINT ubid_mc_period_ck   CHECK (period_key = btrim(period_key) AND length(period_key) > 0),
  CONSTRAINT ubid_mc_currency_ck CHECK (currency_code = lower(currency_code) AND length(currency_code) = 3),
  -- A claim with no evidence is not a claim. Target counts start at 1, so a
  -- paid mission always counted at least one real row.
  CONSTRAINT ubid_mc_progress_ck CHECK (progress_count >= 1)
);

-- 🔑 One payment per mission per period. The index decides, not a code path.
CREATE UNIQUE INDEX IF NOT EXISTS ubid_mc_one_per_period_uk
  ON ubid_mission_claim (customer_id, mission_key, period_key);

CREATE INDEX IF NOT EXISTS ubid_mc_day_idx
  ON ubid_mission_claim (customer_id, day_key, currency_code);

-- A claim is a record of a payment that happened. Like the ledger and the spin
-- record, it cannot be edited or deleted — a correction is a compensating
-- ledger entry, not a rewritten history of what a buyer was told they earned.
CREATE OR REPLACE FUNCTION ubid_mission_claim_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION
    'ubid_mission_claim is append-only: % on %. Write a compensating ledger entry instead.',
    TG_OP, OLD.id
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_mission_claim_no_change ON ubid_mission_claim;
CREATE TRIGGER ubid_mission_claim_no_change
  BEFORE UPDATE OR DELETE ON ubid_mission_claim
  FOR EACH ROW EXECUTE FUNCTION ubid_mission_claim_immutable();

-- ─────────────────────────────────────────────────────────────────────────
-- 🔑 THE DAILY CAP.
--
-- One running total per (customer, PH day, currency), with the cap itself as a
-- CHECK constraint on the row. The claim statement in lib/ubid-missions/claim.ts
-- increments this row in the SAME statement that inserts the claim:
--
--   * two claims arriving together both try to UPDATE this row, so the second
--     blocks on the first's row lock and then re-reads the committed total —
--     ON CONFLICT DO UPDATE guarantees that, which a SELECT sum() cannot;
--   * the constraint is evaluated after the increment, so a claim that would
--     push the day over the cap raises check_violation and takes the claim row
--     down with it. Nothing is half-paid and nothing is silently trimmed.
--
-- `cap_minor` is written from the flag's `daily_cap_minor` on every claim, so
-- changing the config changes the ceiling without a migration. Lowering it
-- below a day's existing total does not rewrite history: the constraint is only
-- checked on rows that are written, so today's existing claims stand and the
-- next claim is refused.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_mission_daily_total (
  customer_id    text NOT NULL,
  day_key        date NOT NULL,
  currency_code  text NOT NULL,
  claimed_minor  bigint NOT NULL DEFAULT 0,
  cap_minor      bigint NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (customer_id, day_key, currency_code),

  CONSTRAINT ubid_mdt_currency_ck CHECK (currency_code = lower(currency_code) AND length(currency_code) = 3),
  CONSTRAINT ubid_mdt_cap_ck      CHECK (cap_minor >= 0),
  -- The cap itself. Not an application check — this is the whole mechanism.
  CONSTRAINT ubid_mdt_within_cap_ck CHECK (claimed_minor >= 0 AND claimed_minor <= cap_minor)
);

-- The same total, derived from the claims themselves. The running row above is
-- a lock to serialise on; this view is how you prove it never drifted from the
-- rows it is supposed to be counting.
CREATE OR REPLACE VIEW ubid_mission_daily_claimed AS
  SELECT customer_id,
         day_key,
         currency_code,
         sum(reward_minor)::bigint AS claimed_minor,
         count(*)::int             AS claim_count
    FROM ubid_mission_claim
   GROUP BY customer_id, day_key, currency_code;

COMMIT;
