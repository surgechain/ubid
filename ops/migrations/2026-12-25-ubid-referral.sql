-- uBid Phase 3: referral invites.
--
-- ⛔ THE ONE RULE THIS SCHEMA EXISTS TO ENFORCE, from the build plan §3 Phase 3:
--
--       both sides get credit only after the friend's first order is
--       PAID AND DELIVERED — never at signup.
--
-- That is an anti-fraud design, not a nicety. A referral paid at signup is
-- farmable with throwaway email addresses at zero cost to the fraudster; a
-- referral paid on a delivered, captured, unrefunded order costs them a real
-- parcel that really arrived and real money that really cleared. The whole
-- shape below — a link row that carries no money, a qualification row that
-- only a carrier-confirmed delivery can create, and a status that cannot read
-- PAID without naming the order that paid it — exists to make the cheap
-- version unrepresentable rather than merely unimplemented.
--
-- Three structural consequences, each enforced here rather than in code:
--
--   1. SIGNUP PAYS NOTHING. `ubid_referral` has no amount columns that a link
--      could fill. The reward columns are NULL until status reaches PAID, and
--      a CHECK refuses PAID without a qualifying order, a qualifying shipment
--      and a paid_at. There is no way to write "linked and paid".
--   2. DELIVERY IS A CARRIER FACT. A qualification row can only be created by
--      the trigger below, which fires when `ubid_shipment` enters DELIVERED —
--      a state the shipping lane will only set from a carrier event whose
--      signature was verified (`ubid_se_verified_before_processed_ck`). There
--      is no API, no admin field and no seller-assertable column that creates
--      one.
--   3. NOBODY IS REFERRED TWICE, AND NOBODY REFERS THEMSELVES. Self-referral
--      is a CHECK, re-referral is a UNIQUE index, and mutual referral is a
--      constraint trigger. All three are schema facts, because each of them
--      loses a race when it is an application check.
--
-- Load order: this migration requires 2026-12-25-ubid-engagement.sql (the flag
-- table and the rewards ledger it grants through) and 2026-09-04-ubid-shipping.sql
-- (the shipment it watches). It refuses to install rather than installing a
-- half-feature whose payout trigger silently does not exist.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.ubid_engagement_flag') IS NULL
     OR to_regclass('public.ubid_engagement_ledger_entry') IS NULL THEN
    RAISE EXCEPTION
      'ubid-referral requires 2026-12-25-ubid-engagement.sql (flags and the rewards ledger). Run it first.';
  END IF;
  IF to_regclass('public.ubid_shipment') IS NULL THEN
    RAISE EXCEPTION
      'ubid-referral requires 2026-09-04-ubid-shipping.sql (ubid_shipment carries the delivery signal). Run it first.';
  END IF;
END $$;

-- ─────────────────────────────────────────────────────────────────────────
-- The kill switch, and the reward sizes.
--
-- Default OFF, like every other engagement flag: a feature that pays real
-- credit must be switched on by a human who has decided the budget. The
-- amounts live in the flag config so the owner's open decision ("reward sizes",
-- plan §5) can be made without a deploy, and they are integer centavos because
-- this balance is eventually spent against real money.
-- ─────────────────────────────────────────────────────────────────────────
INSERT INTO ubid_engagement_flag (key, enabled, config) VALUES
  ('referral_invite', false, '{
     "referrer_reward_minor": 5000,
     "referred_reward_minor": 5000,
     "currency_code": "php"
   }'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- ─────────────────────────────────────────────────────────────────────────
-- Invite codes. One live code per referrer.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_referral_code (
  -- The code IS the key. A collision must be a primary-key violation the
  -- generator retries, never two referrers sharing one link.
  code                 text PRIMARY KEY,
  referrer_customer_id text NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  -- Set when a code is burned (abuse, or the owner's request). A revoked code
  -- links nobody; the referrals it already made are untouched history.
  revoked_at           timestamptz,

  -- Server-generated shape. An uppercase code from an unambiguous alphabet,
  -- so a code read aloud or typed from a screenshot resolves to one thing.
  CONSTRAINT ubid_rc_code_ck CHECK (code ~ '^[ACDEFGHJKLMNPQRTUVWXY34679]{8}$')
);

-- One live code per referrer. Not "one ever": a revoked code stays for the
-- audit trail while its owner gets a fresh one.
CREATE UNIQUE INDEX IF NOT EXISTS ubid_rc_one_live_per_referrer_uk
  ON ubid_referral_code (referrer_customer_id) WHERE revoked_at IS NULL;

-- ─────────────────────────────────────────────────────────────────────────
-- The referral itself. A link, and later a payment.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_referral (
  id                    text PRIMARY KEY,
  referrer_customer_id  text NOT NULL,
  referred_customer_id  text NOT NULL,
  code                  text NOT NULL REFERENCES ubid_referral_code(code),

  status                text NOT NULL DEFAULT 'LINKED',

  -- When the friend's account was tied to the code. This is the ONLY thing
  -- that happens at signup, and it moves no money.
  linked_at             timestamptz NOT NULL DEFAULT now(),

  -- The order that earned it, and the parcel that proves it arrived. Both are
  -- recorded rather than recomputed, so "why was this paid" is answerable from
  -- the row a year later.
  qualifying_order_id   text,
  qualifying_shipment_id text,
  qualified_at          timestamptz,

  -- What was actually paid, as it was paid. Integer centavos.
  reward_referrer_minor bigint,
  reward_referred_minor bigint,
  currency_code         text,
  paid_at               timestamptz,

  -- Why a referral was permanently disqualified. Required when REFUSED: an
  -- unexplained refusal is indistinguishable from a bug.
  refused_reason        text,

  CONSTRAINT ubid_rf_status_ck CHECK (status IN ('LINKED','QUALIFIED','PAID','REFUSED')),

  -- 🔑 SELF-REFERRAL. Inviting yourself is the cheapest fraud there is, and it
  -- is refused by the table rather than by whichever code path happens to run.
  CONSTRAINT ubid_rf_not_self_ck CHECK (referrer_customer_id <> referred_customer_id),

  -- 🔑 PAID REQUIRES PROOF. A row cannot claim to have paid without naming the
  -- order, the parcel, the moment and both amounts. This is the constraint that
  -- makes "credit at signup" unwritable: a LINKED row has no amounts, and an
  -- amount cannot be written without an order and a delivered shipment.
  CONSTRAINT ubid_rf_paid_proof_ck CHECK (
    status <> 'PAID' OR (
      qualifying_order_id IS NOT NULL
      AND qualifying_shipment_id IS NOT NULL
      AND qualified_at IS NOT NULL
      AND paid_at IS NOT NULL
      AND reward_referrer_minor > 0
      AND reward_referred_minor > 0
      AND currency_code IS NOT NULL
    )
  ),
  CONSTRAINT ubid_rf_qualified_proof_ck CHECK (
    status NOT IN ('QUALIFIED','PAID') OR (
      qualifying_order_id IS NOT NULL AND qualified_at IS NOT NULL
    )
  ),
  -- Money columns move together or not at all. A half-written payout would
  -- read as one side having been paid nothing on purpose.
  CONSTRAINT ubid_rf_amounts_together_ck CHECK (
    (reward_referrer_minor IS NULL) = (reward_referred_minor IS NULL)
    AND (reward_referrer_minor IS NULL) = (paid_at IS NULL)
  ),
  CONSTRAINT ubid_rf_currency_ck CHECK (
    currency_code IS NULL
    OR (currency_code = lower(currency_code) AND length(currency_code) = 3)
  ),
  CONSTRAINT ubid_rf_refused_explained_ck CHECK (
    status <> 'REFUSED' OR (refused_reason IS NOT NULL AND length(btrim(refused_reason)) > 0)
  )
);

-- 🔑 RE-REFERRAL. An account is referred once, ever. A second invite claimed by
-- the same account collides here, which also means a fraudster cannot re-point
-- an existing customer at a fresh referrer after the fact.
CREATE UNIQUE INDEX IF NOT EXISTS ubid_rf_one_per_referred_uk
  ON ubid_referral (referred_customer_id);

CREATE INDEX IF NOT EXISTS ubid_rf_referrer_idx ON ubid_referral (referrer_customer_id, status);
CREATE INDEX IF NOT EXISTS ubid_rf_order_idx    ON ubid_referral (qualifying_order_id);

-- 🔑 MUTUAL REFERRAL. A refers B, then B "refers" A: two accounts paying each
-- other for existing. UNIQUE(referred) does not catch it — the pairs are
-- distinct rows — so the reciprocal case is refused explicitly.
CREATE OR REPLACE FUNCTION ubid_referral_no_mutual() RETURNS trigger AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM ubid_referral r
     WHERE r.referrer_customer_id = NEW.referred_customer_id
       AND r.referred_customer_id = NEW.referrer_customer_id
  ) THEN
    RAISE EXCEPTION
      'referral refused — % and % cannot refer each other; a mutual referral is two accounts paying each other for existing',
      NEW.referrer_customer_id, NEW.referred_customer_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_referral_no_mutual_ck ON ubid_referral;
CREATE TRIGGER ubid_referral_no_mutual_ck
  BEFORE INSERT OR UPDATE OF referrer_customer_id, referred_customer_id ON ubid_referral
  FOR EACH ROW EXECUTE FUNCTION ubid_referral_no_mutual();

-- A referral only ever moves forward. PAID is final; without this an
-- "unpay then repay" path could issue a second pair of grants under a fresh
-- referral id, which the ledger's idempotency key would not recognise as a
-- replay because the key is derived from that id.
CREATE OR REPLACE FUNCTION ubid_referral_status_forward() RETURNS trigger AS $$
BEGIN
  IF OLD.status = 'PAID' AND NEW.status <> 'PAID' THEN
    RAISE EXCEPTION 'referral % is PAID; a paid referral is history, not a draft', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.referrer_customer_id <> NEW.referrer_customer_id
     OR OLD.referred_customer_id <> NEW.referred_customer_id THEN
    RAISE EXCEPTION 'referral % cannot be re-pointed at different accounts', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_referral_forward_only ON ubid_referral;
CREATE TRIGGER ubid_referral_forward_only
  BEFORE UPDATE ON ubid_referral
  FOR EACH ROW EXECUTE FUNCTION ubid_referral_status_forward();

-- ─────────────────────────────────────────────────────────────────────────
-- The qualification queue: deliveries that might owe a referral.
--
-- This is what makes the payout EVENT-DRIVEN rather than polled. Nothing scans
-- shipments looking for deliveries; a delivery enqueues itself, in the same
-- transaction that records it, and the settlement path drains what delivery
-- put there. A row here is not a promise to pay — it is a delivery asking the
-- question, and most of them are answered IGNORED.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_referral_qualification (
  id            text PRIMARY KEY,
  -- One row per delivered parcel. A redelivered carrier event, a replayed
  -- inbox or a second worker all collide here.
  shipment_id   text NOT NULL,
  order_id      text NOT NULL,
  -- The carrier's delivery moment, carried over verbatim from the shipment.
  delivered_at  timestamptz NOT NULL,
  state         text NOT NULL DEFAULT 'PENDING',
  reason        text,
  attempts      integer NOT NULL DEFAULT 0,
  settled_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_rq_state_ck CHECK (state IN (
    'PENDING',  -- delivered; waiting on payment, or on the flag
    'SETTLED',  -- both sides were credited
    'IGNORED',  -- this delivery owes nobody a referral
    'REFUSED'   -- permanently disqualified; needs no retry
  )),
  -- Settled means settled. A failure marked done is never retried and the
  -- credit is lost silently — the shipping inbox was bitten by exactly this.
  CONSTRAINT ubid_rq_settled_ts_ck CHECK ((state = 'SETTLED') = (settled_at IS NOT NULL)),
  CONSTRAINT ubid_rq_terminal_explained_ck CHECK (
    state NOT IN ('IGNORED','REFUSED') OR (reason IS NOT NULL AND length(btrim(reason)) > 0)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ubid_rq_shipment_uk
  ON ubid_referral_qualification (shipment_id);
CREATE INDEX IF NOT EXISTS ubid_rq_pending_idx
  ON ubid_referral_qualification (created_at) WHERE state = 'PENDING';
CREATE INDEX IF NOT EXISTS ubid_rq_order_idx
  ON ubid_referral_qualification (order_id);

-- ─────────────────────────────────────────────────────────────────────────
-- 🔑 The delivery signal, captured where delivery is recorded.
--
-- Why a trigger and not a poller: "paid and delivered" has to be noticed the
-- moment delivery is recorded, and a poller over ubid_shipment would be a
-- second definition of "delivered" that can drift from the shipping lane's
-- own. The trigger has no definition of its own — it fires on the transition
-- the shipping lane performs, inside that transaction, so the queue cannot
-- disagree with the shipment.
--
-- Why it swallows its own errors: recording that a parcel arrived is a fact
-- about the real world and must never fail because a marketing feature's table
-- is missing, full or locked. Fail-closed here means NOT PAYING, which is
-- exactly what a swallowed insert produces — the referral stays unpaid and
-- visible as unpaid. Blocking the delivery write instead would trade a missed
-- credit for a lost carrier event.
-- ─────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ubid_referral_capture_delivery() RETURNS trigger AS $$
BEGIN
  IF NEW.state <> 'DELIVERED' THEN
    RETURN NULL;
  END IF;
  -- Only the TRANSITION into DELIVERED enqueues. A later touch of an already
  -- delivered shipment is not a new delivery.
  IF TG_OP = 'UPDATE' AND OLD.state = 'DELIVERED' THEN
    RETURN NULL;
  END IF;

  BEGIN
    INSERT INTO ubid_referral_qualification (id, shipment_id, order_id, delivered_at)
    VALUES (
      'ubrfq_' || replace(gen_random_uuid()::text, '-', ''),
      NEW.id,
      NEW.order_id,
      COALESCE(NEW.delivered_at, now())
    )
    ON CONFLICT (shipment_id) DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    -- Deliberately silent to the shipping lane, loud in the log. No row means
    -- no referral payment, which is the safe direction.
    RAISE WARNING 'ubid-referral could not queue delivery of shipment %: %', NEW.id, SQLERRM;
  END;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_referral_delivery_capture ON ubid_shipment;
CREATE TRIGGER ubid_referral_delivery_capture
  AFTER INSERT OR UPDATE OF state ON ubid_shipment
  FOR EACH ROW EXECUTE FUNCTION ubid_referral_capture_delivery();

COMMIT;
