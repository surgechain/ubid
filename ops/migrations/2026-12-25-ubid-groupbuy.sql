-- uBid Phase 4: group buy / team purchase (Pinduoduo-style).
--
-- A deal needs N real buyers inside a REAL window; the unit price falls as the
-- team fills; a team that does not fill FAILS and owes every member their money
-- back. Three of those four words are the whole schema: real, falls, owes.
--
-- ⛔ THE DESIGN RULE, restated in DDL because application code forgets it:
--
--   1. THE WINDOW IS STORED, NOT A DURATION. `ends_at` is a column, and the
--      guard trigger below refuses any UPDATE that moves `starts_at`,
--      `ends_at` or `target_count` — so a countdown can never restart and a
--      team can never be extended "just this once" to rescue it.
--   2. THE HEADCOUNT IS A COUNT OF ROWS. There is deliberately no
--      `member_count`, no `joined_count` and no `display_count` column
--      anywhere in this file. "3 of 5 joined" is `count(*)` over
--      ubid_groupbuy_join. A stored counter can drift, and a drifted counter is
--      indistinguishable from a padded one. A team with one member says one.
--      There is also no `quantity` on a join: one join is one seat, so a
--      headcount can never be inflated by a basket size.
--   3. CLOSING IS THE DATABASE CLOCK'S DECISION. The guard refuses a close
--      while `ends_at > now()`, so no client, workflow or hand-written UPDATE
--      can settle a team early — not even one that passes its own "now".
--   4. A FAILED TEAM MUST OWE. A deferred constraint trigger refuses the
--      transition to FAILED unless a refund obligation exists for EVERY join,
--      and refuses MET unless one exists for every member who was quoted more
--      than the price that ended up applying. "We failed and said nothing" is
--      unrepresentable.
--
-- 💰 MONEY. A group buy takes money before the outcome is known, which is the
-- hard part. Payments are parked (no Xendit credentials), so NOTHING here
-- captures, authorises or refunds anything, and no row here is written to
-- `ubid_ledger_entry` — the seller money core is frozen and records money that
-- actually moved, which so far is none. What this schema builds instead is the
-- STATE MACHINE and the OBLIGATION RECORD the money path will attach to:
--
--   * `ubid_groupbuy_join.collected_minor` is what a provider actually took
--     from that buyer. It is 0 everywhere today, and that is the honest value,
--     not a placeholder for a capture we are pretending happened.
--   * `ubid_groupbuy_refund_obligation` records the ENTITLEMENT separately
--     from the CASH: `amount_minor` is what the buyer is owed in principle,
--     `collected_minor` is what is actually held, and the
--     `ubid_groupbuy_refund_due` view reports LEAST of the two as what could be
--     moved today. With payments parked that is 0 on every row, so the
--     obligations are provably recorded and provably not yet payable.
--   * Discharging an obligation will, when a provider exists, append a REFUND
--     entry through the frozen ubid-ledger service as a COMPENSATING DEBIT
--     (never a rewrite), keyed off `provider_refund_id`. That column exists for
--     that anchor and is null until a real refund happens.
--
-- Runs AFTER 2026-12-25-ubid-engagement.sql (the flag table) and
-- 2026-09-04-ubid-price-history.sql (the substantiated-discount guard a tier
-- price is checked against).

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────
-- The team: one offer, one real window, one target headcount.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_groupbuy_team (
  id                       text PRIMARY KEY,
  offer_id                 text NOT NULL,
  -- 🔑 The price row a tier price is substantiated against. NOT NULL on
  -- purpose: a tier price is a claim about a discount, and a claim with
  -- nothing to check it against is a marketing number. Without this column
  -- there is no way to call the substantiated-discount guard at all.
  price_id                 text NOT NULL,
  currency_code            text NOT NULL,

  -- The headcount the team must REACH for the deal to happen. Two, at least:
  -- a "group" of one is a normal sale wearing a countdown.
  target_count             integer NOT NULL,

  -- The real window. Stored, absolute, immutable.
  starts_at                timestamptz NOT NULL DEFAULT now(),
  ends_at                  timestamptz NOT NULL,

  state                    text NOT NULL DEFAULT 'FORMING',

  -- Everything below is written once, by the closer, from the stored window
  -- and the real join count. Null while the team is still forming.
  closed_at                timestamptz,
  -- The count AT CLOSE. Recorded because it is the figure that decided the
  -- outcome and the price, and it must stay auditable afterwards. It is not a
  -- live counter: nothing reads it to render "N joined".
  final_headcount          integer,
  final_tier_id            text,
  final_unit_price_minor   bigint,

  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_gbt_state_ck CHECK (state IN ('FORMING','MET','FAILED','SETTLED')),
  CONSTRAINT ubid_gbt_target_ck CHECK (target_count >= 2),
  CONSTRAINT ubid_gbt_currency_ck CHECK (currency_code = lower(currency_code) AND length(currency_code) = 3),

  -- A window with real urgency has both a floor and a ceiling. An hour is the
  -- shortest a buyer could plausibly rally anyone; thirty days is the longest
  -- a countdown can claim to be urgent without lying about it.
  CONSTRAINT ubid_gbt_window_ck CHECK (
    ends_at >= starts_at + interval '1 hour' AND ends_at <= starts_at + interval '30 days'
  ),

  -- Closure coherence. A forming team has no outcome; a closed one has all of
  -- it. There is no half-closed state for a reader to misinterpret.
  CONSTRAINT ubid_gbt_forming_ck CHECK (
    state <> 'FORMING' OR (closed_at IS NULL AND final_headcount IS NULL
                           AND final_tier_id IS NULL AND final_unit_price_minor IS NULL)
  ),
  CONSTRAINT ubid_gbt_closed_ck CHECK (
    state = 'FORMING' OR (closed_at IS NOT NULL AND final_headcount IS NOT NULL)
  ),
  CONSTRAINT ubid_gbt_headcount_ck CHECK (final_headcount IS NULL OR final_headcount >= 0),

  -- 🔑 The honesty constraint. MET means the target was actually reached;
  -- FAILED means it actually was not. A team cannot be recorded as having
  -- filled when the real count says otherwise.
  CONSTRAINT ubid_gbt_outcome_ck CHECK (
    state = 'FORMING'
    OR (state IN ('MET','SETTLED') AND final_headcount >= target_count)
    OR (state = 'FAILED' AND final_headcount < target_count)
  ),
  -- A team that closed with members has a price; one that closed with nobody
  -- in it has nothing to price.
  CONSTRAINT ubid_gbt_price_ck CHECK (
    final_headcount IS NULL
    OR (final_headcount = 0 AND final_unit_price_minor IS NULL AND final_tier_id IS NULL)
    OR (final_headcount > 0 AND final_unit_price_minor > 0 AND final_tier_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS ubid_gbt_offer_idx ON ubid_groupbuy_team (offer_id, state, ends_at);
-- The closer's working set: forming teams whose window has run out.
CREATE INDEX IF NOT EXISTS ubid_gbt_due_idx ON ubid_groupbuy_team (ends_at)
  WHERE state = 'FORMING';

-- ─────────────────────────────────────────────────────────────────────────
-- Tiers: the price at each headcount. Falling, by construction.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_groupbuy_tier (
  id                 text PRIMARY KEY,
  team_id            text NOT NULL REFERENCES ubid_groupbuy_team(id),
  -- The headcount at which this price starts applying.
  min_headcount      integer NOT NULL,
  unit_price_minor   bigint NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_gbr_min_ck CHECK (min_headcount >= 1),
  CONSTRAINT ubid_gbr_price_ck CHECK (unit_price_minor > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS ubid_gbr_team_min_uk
  ON ubid_groupbuy_tier (team_id, min_headcount);

ALTER TABLE ubid_groupbuy_team
  DROP CONSTRAINT IF EXISTS ubid_gbt_final_tier_fk;
ALTER TABLE ubid_groupbuy_team
  ADD CONSTRAINT ubid_gbt_final_tier_fk
  FOREIGN KEY (final_tier_id) REFERENCES ubid_groupbuy_tier(id);

-- A tier is immutable. A seller who wants different prices starts a different
-- team: changing the price under people who already joined on the strength of
-- it is the bait-and-switch this whole feature has to not be.
CREATE OR REPLACE FUNCTION ubid_groupbuy_tier_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION
    'ubid_groupbuy_tier is write-once: % on %. Tier prices cannot change under a team that is already forming.',
    TG_OP, OLD.id
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_groupbuy_tier_no_change ON ubid_groupbuy_tier;
CREATE TRIGGER ubid_groupbuy_tier_no_change
  BEFORE UPDATE OR DELETE ON ubid_groupbuy_tier
  FOR EACH ROW EXECUTE FUNCTION ubid_groupbuy_tier_immutable();

-- 🔑 "The price drops as the team fills" must be TRUE, not a slogan. Checked
-- once per transaction at commit, so a tier table can be built across several
-- statements:
--   * a tier must exist at headcount 1, so every headcount has a price and the
--     quote shown to the first joiner is a real one;
--   * prices must fall strictly as min_headcount rises — a flat or rising tier
--     would put a "price drops" promise on a deal where it does not;
--   * at least one tier must sit above 1 and at or below the target, so
--     reaching the target actually costs less than buying alone. Without this
--     a team could "succeed" at the solo price, which is a countdown attached
--     to no discount at all.
CREATE OR REPLACE FUNCTION ubid_groupbuy_tiers_coherent() RETURNS trigger AS $$
DECLARE
  subject text;
  team    ubid_groupbuy_team%ROWTYPE;
  tiers   integer;
  bad     integer;
  reward  integer;
BEGIN
  -- NEW is unassigned on DELETE and OLD on INSERT, so the row is picked by
  -- operation rather than with COALESCE over both.
  IF TG_OP = 'DELETE' THEN
    subject := OLD.team_id;
  ELSE
    subject := NEW.team_id;
  END IF;

  SELECT * INTO team FROM ubid_groupbuy_team WHERE id = subject;
  IF NOT FOUND THEN
    RETURN NULL;  -- the team itself is gone; nothing to judge
  END IF;

  SELECT count(*) INTO tiers FROM ubid_groupbuy_tier WHERE team_id = team.id;
  IF tiers = 0 THEN
    RETURN NULL;  -- a team being built, not a team with broken tiers
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM ubid_groupbuy_tier WHERE team_id = team.id AND min_headcount = 1
  ) THEN
    RAISE EXCEPTION
      'group buy % has no tier at headcount 1, so some headcounts have no price',
      team.id USING ERRCODE = 'check_violation';
  END IF;

  SELECT count(*) INTO bad FROM (
    SELECT unit_price_minor,
           lag(unit_price_minor) OVER (ORDER BY min_headcount) AS prev
      FROM ubid_groupbuy_tier WHERE team_id = team.id
  ) s WHERE s.prev IS NOT NULL AND s.unit_price_minor >= s.prev;
  IF bad > 0 THEN
    RAISE EXCEPTION
      'group buy % has a tier that does not fall as the team grows; the price must drop, not hold or rise',
      team.id USING ERRCODE = 'check_violation';
  END IF;

  SELECT count(*) INTO reward FROM ubid_groupbuy_tier
   WHERE team_id = team.id AND min_headcount > 1 AND min_headcount <= team.target_count;
  IF reward = 0 THEN
    RAISE EXCEPTION
      'group buy % reaches its target of % at the same price as buying alone; that is a countdown with no discount behind it',
      team.id, team.target_count USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_groupbuy_tiers_coherent_ck ON ubid_groupbuy_tier;
CREATE CONSTRAINT TRIGGER ubid_groupbuy_tiers_coherent_ck
  AFTER INSERT OR UPDATE OR DELETE ON ubid_groupbuy_tier
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ubid_groupbuy_tiers_coherent();

-- ─────────────────────────────────────────────────────────────────────────
-- Joins. One row per member. THE headcount.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_groupbuy_join (
  id                 text PRIMARY KEY,
  team_id            text NOT NULL REFERENCES ubid_groupbuy_team(id),
  customer_id        text NOT NULL,

  -- The ceiling promised to THIS buyer: the tier price in force at the
  -- headcount including them. Set by the trigger below from the tier table,
  -- never from a request body. Because tiers only fall and a headcount only
  -- rises, this is the most the buyer can ever pay — so the only direction the
  -- final price can move is down, and the only money that can be owed back is
  -- a refund, never a surcharge.
  quoted_minor       bigint NOT NULL,

  -- 💰 What a payment provider actually took from this buyer. Zero today,
  -- because payments are parked and nothing has been captured. It is a real
  -- zero, not a stub: every refund figure derives from it, so a fake value
  -- here would manufacture a refund that could never be paid.
  collected_minor    bigint NOT NULL DEFAULT 0,
  payment_state      text NOT NULL DEFAULT 'UNCOLLECTED',
  payment_ref        text,

  joined_at          timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_gbj_quote_ck CHECK (quoted_minor > 0),
  CONSTRAINT ubid_gbj_collected_ck CHECK (collected_minor >= 0 AND collected_minor <= quoted_minor),
  CONSTRAINT ubid_gbj_payment_state_ck CHECK (payment_state IN (
    'UNCOLLECTED',  -- no provider has been asked for anything (today, all of them)
    'AUTHORIZED',   -- held, not taken: a failed team voids this, no refund needed
    'CAPTURED',     -- taken: a failed team owes it back
    'REFUNDED'      -- given back
  )),
  -- Money and its state cannot disagree. Nothing captured means nothing held.
  CONSTRAINT ubid_gbj_money_state_ck CHECK (
    (payment_state IN ('UNCOLLECTED','AUTHORIZED') AND collected_minor = 0)
    OR (payment_state = 'CAPTURED' AND collected_minor > 0)
    OR payment_state = 'REFUNDED'
  )
);

-- 🔑 Joining is idempotent per (customer, team), decided by the index rather
-- than by a code path that can lose the race. A double-tapped "join" button
-- adds one member, and the headcount it feeds counts one.
CREATE UNIQUE INDEX IF NOT EXISTS ubid_gbj_one_per_customer_uk
  ON ubid_groupbuy_join (team_id, customer_id);

CREATE INDEX IF NOT EXISTS ubid_gbj_customer_idx ON ubid_groupbuy_join (customer_id, joined_at DESC);

-- The server prices the seat, and the window decides whether there is a seat.
--
-- Both halves are here rather than in application code because both are things
-- a client would otherwise get to influence: the price it pays, and whether a
-- finished deal is still open. `now()` is the database clock — a caller cannot
-- pass a different one.
CREATE OR REPLACE FUNCTION ubid_groupbuy_join_gate() RETURNS trigger AS $$
DECLARE
  team      ubid_groupbuy_team%ROWTYPE;
  seats     integer;
  tier      ubid_groupbuy_tier%ROWTYPE;
BEGIN
  SELECT * INTO team FROM ubid_groupbuy_team WHERE id = NEW.team_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'group buy % does not exist', NEW.team_id USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF team.state <> 'FORMING' THEN
    RAISE EXCEPTION 'group buy % is % and is not taking members', team.id, team.state
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF now() >= team.ends_at THEN
    RAISE EXCEPTION 'group buy % ended at % and cannot be joined', team.id, team.ends_at
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF now() < team.starts_at THEN
    RAISE EXCEPTION 'group buy % has not started', team.id USING ERRCODE = 'restrict_violation';
  END IF;

  SELECT count(*) INTO seats FROM ubid_groupbuy_join WHERE team_id = team.id;

  -- The quote is the tier for the headcount INCLUDING this join. Under
  -- concurrency two joiners can both read the same `seats` and both be quoted
  -- the higher tier while the real final headcount is lower-priced; that errs
  -- toward over-quoting, which becomes a refund obligation at close rather
  -- than an under-charge nobody can collect.
  SELECT * INTO tier FROM ubid_groupbuy_tier
   WHERE team_id = team.id AND min_headcount <= seats + 1
   ORDER BY min_headcount DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'group buy % has no tier price for headcount %', team.id, seats + 1
      USING ERRCODE = 'check_violation';
  END IF;

  -- Whatever the caller supplied is discarded. The price is uBid's to state.
  NEW.quoted_minor := tier.unit_price_minor;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_groupbuy_join_gate_t ON ubid_groupbuy_join;
CREATE TRIGGER ubid_groupbuy_join_gate_t
  BEFORE INSERT ON ubid_groupbuy_join
  FOR EACH ROW EXECUTE FUNCTION ubid_groupbuy_join_gate();

-- A join is a fact about a headcount other buyers were shown. It cannot be
-- deleted, and only the money fields may move — forward only. Removing a join
-- would retroactively falsify every "N of M joined" already displayed.
CREATE OR REPLACE FUNCTION ubid_groupbuy_join_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION
      'ubid_groupbuy_join is permanent: a member cannot be removed from %, because the headcount others were shown included them.',
      OLD.team_id USING ERRCODE = 'restrict_violation';
  END IF;

  IF NEW.team_id <> OLD.team_id OR NEW.customer_id <> OLD.customer_id
     OR NEW.joined_at <> OLD.joined_at OR NEW.quoted_minor <> OLD.quoted_minor THEN
    RAISE EXCEPTION
      'a join records who joined, when, and at what quote; none of that can be rewritten (join %)',
      OLD.id USING ERRCODE = 'restrict_violation';
  END IF;

  IF OLD.payment_state = 'REFUNDED' AND NEW.payment_state <> 'REFUNDED' THEN
    RAISE EXCEPTION 'join % is already refunded; the money path does not run backwards', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_groupbuy_join_guard_t ON ubid_groupbuy_join;
CREATE TRIGGER ubid_groupbuy_join_guard_t
  BEFORE UPDATE OR DELETE ON ubid_groupbuy_join
  FOR EACH ROW EXECUTE FUNCTION ubid_groupbuy_join_guard();

-- 🔑 The real headcount, as a view, so even a hand-written SQL read gets the
-- honest number. count(*) over joins. No floor, no padding, no multiplier.
CREATE OR REPLACE VIEW ubid_groupbuy_headcount AS
  SELECT t.id              AS team_id,
         t.target_count,
         t.state,
         t.ends_at,
         count(j.id)::int  AS headcount,
         -- How many MORE are needed. Clamped at zero because "needs -2 more"
         -- is not a thing, but never clamped upward.
         GREATEST(t.target_count - count(j.id)::int, 0) AS needed
    FROM ubid_groupbuy_team t
    LEFT JOIN ubid_groupbuy_join j ON j.team_id = t.id
   GROUP BY t.id, t.target_count, t.state, t.ends_at;

-- ─────────────────────────────────────────────────────────────────────────
-- 💰 Refund obligations. What uBid owes, and to whom, after an outcome.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_groupbuy_refund_obligation (
  id                    text PRIMARY KEY,
  team_id               text NOT NULL REFERENCES ubid_groupbuy_team(id),
  -- One obligation per join. A second one would double-refund.
  join_id               text NOT NULL REFERENCES ubid_groupbuy_join(id),
  customer_id           text NOT NULL,
  currency_code         text NOT NULL,

  reason                text NOT NULL,

  -- The arithmetic, stored in full so the figure can be re-derived rather than
  -- trusted: the buyer was promised `quoted_minor`, the outcome says they
  -- should pay `settled_price_minor` (zero when the team failed and the sale
  -- never happened), and the difference is what they are owed.
  quoted_minor          bigint NOT NULL,
  settled_price_minor   bigint NOT NULL,
  amount_minor          bigint NOT NULL,

  -- 💰 What is actually held for this buyer. Zero while payments are parked,
  -- which is why `ubid_groupbuy_refund_due` reports nothing payable yet.
  collected_minor       bigint NOT NULL DEFAULT 0,

  state                 text NOT NULL DEFAULT 'OWED',
  -- The provider's refund id, and the anchor a future ubid-ledger REFUND entry
  -- derives its idempotency key from. Null until money actually moves back.
  provider_refund_id    text,
  discharged_at         timestamptz,
  note                  text,
  created_at            timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_gbo_reason_ck CHECK (reason IN (
    -- The team did not fill. The sale did not happen; everything comes back.
    'TEAM_FAILED',
    -- The team filled past this member's tier. They were quoted more than the
    -- price that ended up applying, and the difference is theirs.
    'TIER_IMPROVED'
  )),
  CONSTRAINT ubid_gbo_state_ck CHECK (state IN (
    'OWED',            -- recorded, not yet paid back
    'DISCHARGED',      -- a real refund was executed
    'NOT_COLLECTABLE'  -- nothing was ever taken, so there is nothing to return
  )),
  CONSTRAINT ubid_gbo_currency_ck CHECK (currency_code = lower(currency_code) AND length(currency_code) = 3),
  -- 🔑 The amount cannot disagree with the numbers it came from.
  CONSTRAINT ubid_gbo_amount_ck CHECK (amount_minor = quoted_minor - settled_price_minor),
  -- An obligation for nothing is not an obligation. A zero row would make
  -- "owes nothing" and "owes an amount" look the same in a list.
  CONSTRAINT ubid_gbo_positive_ck CHECK (amount_minor > 0),
  CONSTRAINT ubid_gbo_settled_ck CHECK (settled_price_minor >= 0),
  CONSTRAINT ubid_gbo_collected_ck CHECK (collected_minor >= 0 AND collected_minor <= quoted_minor),
  -- A failed team means no sale at all, so nothing is owed by the buyer.
  CONSTRAINT ubid_gbo_failed_ck CHECK (reason <> 'TEAM_FAILED' OR settled_price_minor = 0),
  -- A discharge is evidence-bearing: an id and a time, and money that was
  -- actually there to give back.
  CONSTRAINT ubid_gbo_discharge_ck CHECK (
    state <> 'DISCHARGED'
    OR (provider_refund_id IS NOT NULL AND discharged_at IS NOT NULL AND collected_minor > 0)
  ),
  -- "Nothing to return" is only true when nothing was taken.
  CONSTRAINT ubid_gbo_uncollectable_ck CHECK (
    state <> 'NOT_COLLECTABLE' OR collected_minor = 0
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ubid_gbo_one_per_join_uk
  ON ubid_groupbuy_refund_obligation (join_id);
CREATE INDEX IF NOT EXISTS ubid_gbo_open_idx
  ON ubid_groupbuy_refund_obligation (state, created_at) WHERE state = 'OWED';
CREATE INDEX IF NOT EXISTS ubid_gbo_customer_idx
  ON ubid_groupbuy_refund_obligation (customer_id, created_at DESC);

-- The facts an obligation records are never rewritten — only its state moves,
-- and only forward. This is the rule the money core lives by: a correction is a
-- new record, not an edit to the old one.
CREATE OR REPLACE FUNCTION ubid_groupbuy_obligation_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION
      'ubid_groupbuy_refund_obligation is append-only: obligation % cannot be deleted. Discharge it or mark it NOT_COLLECTABLE.',
      OLD.id USING ERRCODE = 'restrict_violation';
  END IF;

  IF NEW.join_id <> OLD.join_id OR NEW.team_id <> OLD.team_id
     OR NEW.customer_id <> OLD.customer_id OR NEW.reason <> OLD.reason
     OR NEW.quoted_minor <> OLD.quoted_minor
     OR NEW.settled_price_minor <> OLD.settled_price_minor
     OR NEW.amount_minor <> OLD.amount_minor
     -- 💰 Including what was held. An obligation that could be topped up after
     -- the fact would let a refund be recorded against money that arrived from
     -- nowhere. If reality disagrees, that is a new record, not an edit.
     OR NEW.collected_minor <> OLD.collected_minor THEN
    RAISE EXCEPTION
      'what obligation % records cannot be rewritten; only its state may move',
      OLD.id USING ERRCODE = 'restrict_violation';
  END IF;

  IF OLD.state <> 'OWED' AND NEW.state <> OLD.state THEN
    RAISE EXCEPTION 'obligation % is already %, which is final', OLD.id, OLD.state
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_groupbuy_obligation_guard_t ON ubid_groupbuy_refund_obligation;
CREATE TRIGGER ubid_groupbuy_obligation_guard_t
  BEFORE UPDATE OR DELETE ON ubid_groupbuy_refund_obligation
  FOR EACH ROW EXECUTE FUNCTION ubid_groupbuy_obligation_guard();

-- An obligation belongs to an outcome, so a forming team must never have one:
-- telling a buyer they are owed a refund while their team is still running is
-- the same lie in the other direction.
--
-- DEFERRED rather than BEFORE INSERT on purpose. Closing a team is ONE
-- statement (the pooled connection this code is handed cannot be trusted to
-- hold a transaction across calls), and inside one statement a trigger reading
-- the team table does not see the sibling CTE's UPDATE. Judging at commit sees
-- the finished picture instead — and still refuses an obligation written
-- against a team that was never closed at all.
CREATE OR REPLACE FUNCTION ubid_groupbuy_obligation_needs_outcome() RETURNS trigger AS $$
DECLARE
  st text;
BEGIN
  SELECT state INTO st FROM ubid_groupbuy_team WHERE id = NEW.team_id;
  IF st IS NULL OR st = 'FORMING' THEN
    RAISE EXCEPTION
      'group buy % is still forming; there is no outcome yet to owe a refund for',
      NEW.team_id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_groupbuy_obligation_outcome_ck ON ubid_groupbuy_refund_obligation;
CREATE CONSTRAINT TRIGGER ubid_groupbuy_obligation_outcome_ck
  AFTER INSERT ON ubid_groupbuy_refund_obligation
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ubid_groupbuy_obligation_needs_outcome();

-- 💰 What is owed and what could actually be moved. The gap between the two is
-- the honest statement of where this feature stands without a payment
-- provider: entitlements recorded, nothing payable.
CREATE OR REPLACE VIEW ubid_groupbuy_refund_due AS
  SELECT o.*,
         LEAST(o.amount_minor, o.collected_minor) AS payable_minor
    FROM ubid_groupbuy_refund_obligation o;

-- ─────────────────────────────────────────────────────────────────────────
-- The team guard: the window, the clock, and the one-way state machine.
-- ─────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ubid_groupbuy_team_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION
      'group buy % cannot be deleted: buyers joined it and are owed an outcome.',
      OLD.id USING ERRCODE = 'restrict_violation';
  END IF;

  -- ⛔ The window is a stored instant and it never moves. Not forward to
  -- rescue a team that is about to fail, not backward to end one early, not
  -- "reset" to start the countdown again.
  IF NEW.ends_at <> OLD.ends_at THEN
    RAISE EXCEPTION
      'group buy %: the window ends at % and cannot be extended, shortened or restarted.',
      OLD.id, OLD.ends_at USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.starts_at <> OLD.starts_at THEN
    RAISE EXCEPTION 'group buy %: the window start cannot be moved.', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  -- Lowering the target would turn a failing team into a successful one
  -- without a single extra buyer.
  IF NEW.target_count <> OLD.target_count THEN
    RAISE EXCEPTION
      'group buy %: the target of % cannot change; buyers joined on the strength of it.',
      OLD.id, OLD.target_count USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.offer_id <> OLD.offer_id OR NEW.price_id <> OLD.price_id
     OR NEW.currency_code <> OLD.currency_code THEN
    RAISE EXCEPTION 'group buy %: what is being sold cannot change.', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;

  -- The outcome is written once.
  IF OLD.closed_at IS NOT NULL AND NEW.closed_at IS DISTINCT FROM OLD.closed_at THEN
    RAISE EXCEPTION 'group buy % closed at %; that cannot be rewritten.', OLD.id, OLD.closed_at
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.final_headcount IS NOT NULL
     AND (NEW.final_headcount IS DISTINCT FROM OLD.final_headcount
          OR NEW.final_unit_price_minor IS DISTINCT FROM OLD.final_unit_price_minor
          OR NEW.final_tier_id IS DISTINCT FROM OLD.final_tier_id) THEN
    RAISE EXCEPTION
      'group buy % closed with % members at %; the recorded outcome cannot be rewritten.',
      OLD.id, OLD.final_headcount, OLD.final_unit_price_minor
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF NEW.state <> OLD.state THEN
    -- One way only: forming, then an outcome, then settlement. Nothing comes
    -- back to FORMING, and FAILED is the end of the line.
    IF NOT ((OLD.state = 'FORMING' AND NEW.state IN ('MET','FAILED'))
            OR (OLD.state = 'MET' AND NEW.state = 'SETTLED')) THEN
      RAISE EXCEPTION 'group buy %: % -> % is not a transition this machine has.',
        OLD.id, OLD.state, NEW.state USING ERRCODE = 'restrict_violation';
    END IF;

    -- ⛔ Closing is the stored window's decision, measured against the
    -- database clock. No client, workflow or manual UPDATE closes a team
    -- early, whatever "now" it believes in.
    IF OLD.state = 'FORMING' AND now() < OLD.ends_at THEN
      RAISE EXCEPTION
        'group buy % runs until % and cannot be closed before then (it is now %).',
        OLD.id, OLD.ends_at, now() USING ERRCODE = 'restrict_violation';
    END IF;

    -- 🔑 The recorded headcount must be the real one. Not a number the closer
    -- believed, not one a caller supplied: count(*) at the moment of close.
    IF NEW.state IN ('MET','FAILED')
       AND NEW.final_headcount <> (SELECT count(*)::int FROM ubid_groupbuy_join WHERE team_id = OLD.id) THEN
      RAISE EXCEPTION
        'group buy %: closing with a headcount of % when % buyers actually joined.',
        OLD.id, NEW.final_headcount,
        (SELECT count(*)::int FROM ubid_groupbuy_join WHERE team_id = OLD.id)
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_groupbuy_team_guard_t ON ubid_groupbuy_team;
CREATE TRIGGER ubid_groupbuy_team_guard_t
  BEFORE UPDATE OR DELETE ON ubid_groupbuy_team
  FOR EACH ROW EXECUTE FUNCTION ubid_groupbuy_team_guard();

-- 🔑 A FAILED team must OWE. Deferred to commit, so the closer may write the
-- state and then the obligations in one transaction — but it cannot write the
-- state and stop. "The team failed" and "we recorded what we owe you" are the
-- same event or neither happened.
--
-- The MET half is the mirror: anyone quoted more than the price that ended up
-- applying is owed the difference, because the headcount AT CLOSE decides the
-- price, not the headcount when they joined.
CREATE OR REPLACE FUNCTION ubid_groupbuy_outcome_owes() RETURNS trigger AS $$
DECLARE
  missing integer;
BEGIN
  IF NEW.state = 'FAILED' THEN
    SELECT count(*) INTO missing
      FROM ubid_groupbuy_join j
      LEFT JOIN ubid_groupbuy_refund_obligation o ON o.join_id = j.id
     WHERE j.team_id = NEW.id AND o.id IS NULL;
    IF missing > 0 THEN
      RAISE EXCEPTION
        'group buy % failed with % member(s) owed nothing on record. A failed team must record a refund obligation for every member.',
        NEW.id, missing USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.state IN ('MET','SETTLED') AND NEW.final_unit_price_minor IS NOT NULL THEN
    SELECT count(*) INTO missing
      FROM ubid_groupbuy_join j
      LEFT JOIN ubid_groupbuy_refund_obligation o ON o.join_id = j.id
     WHERE j.team_id = NEW.id
       AND j.quoted_minor > NEW.final_unit_price_minor
       AND o.id IS NULL;
    IF missing > 0 THEN
      RAISE EXCEPTION
        'group buy % met its target at % but % member(s) quoted more than that have no refund obligation.',
        NEW.id, NEW.final_unit_price_minor, missing USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_groupbuy_outcome_owes_ck ON ubid_groupbuy_team;
CREATE CONSTRAINT TRIGGER ubid_groupbuy_outcome_owes_ck
  AFTER UPDATE ON ubid_groupbuy_team
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ubid_groupbuy_outcome_owes();

-- ─────────────────────────────────────────────────────────────────────────
-- The flag. Off, like every other engagement feature, until someone rules.
-- ─────────────────────────────────────────────────────────────────────────
INSERT INTO ubid_engagement_flag (key, enabled, config) VALUES
  ('group_buy', false, '{"max_teams": 24}'::jsonb)
ON CONFLICT (key) DO NOTHING;

COMMIT;
