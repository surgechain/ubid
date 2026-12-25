-- uBid Phase 3 · price-drop and back-in-stock alerts.
--
-- Three things live here that application code must not be trusted with:
--
--   1. DEDUPE IS A UNIQUE CONSTRAINT, never an application check. One price
--      movement notifies a buyer exactly once because a second claim for the
--      same movement collides on `ubid_alert_notification.dedupe_key`. A check
--      loses a race between two workers; the index does not. Medusa v2
--      schedules a job on EVERY worker, so that race is the normal case, not
--      the exotic one.
--
--   2. A CLAIM THAT CANNOT BE BACKED CANNOT BE STORED. `was_minor` and
--      `discount_pct` are both-or-neither, the "was" must be strictly above the
--      price being charged, and a percentage must be strictly positive. These
--      are the same three refusals `substantiateDiscount` makes in C-12, written
--      again in DDL so a future caller that forgets the guard cannot persist a
--      "was ₱2,000, −0%" row and have a mail renderer print it.
--
--   3. OPT-OUT IS A REAL COLUMN. 🚨 ADR-011 §F-43 records that this build has
--      NO consent artefact of any kind — no preference centre, no consent
--      column on `notification`, and nothing in Medusa's notification module to
--      inherit. So the opt-out this schema adds is deliberately narrow and
--      makes no claim to be a consent system: it is withdrawal, for THESE
--      alerts, recorded as an evidenced act with a timestamp. The grant side is
--      the subscription row itself — a buyer asking to be told about one offer
--      — which is the nearest thing to a specific, informed request that
--      exists. ⛔ The lawful-basis ruling ADR-011 §owed-rulings-1 asks for is
--      NOT answered here and must not be read as answered.
--
-- Amounts are integer centavos throughout, as in the rewards ledger: a float
-- price in a buyer-facing claim is a number nobody can reconcile.

BEGIN;

-- Flags live in the engagement table so a surface has one place to ask, and
-- `flagFor` already fails closed on a missing row. Refusing early is better
-- than inserting into a table that does not exist and leaving half of this
-- migration applied.
DO $$
BEGIN
  IF to_regclass('public.ubid_engagement_flag') IS NULL THEN
    RAISE EXCEPTION
      'ubid_engagement_flag is missing — apply 2026-12-25-ubid-engagement.sql before this migration';
  END IF;
END
$$;

-- ─────────────────────────────────────────────────────────────────────────
-- Feature flags, one per alert type. Either can be killed without the other.
-- Default OFF: an alert class nobody has switched on must send nothing.
-- ─────────────────────────────────────────────────────────────────────────
INSERT INTO ubid_engagement_flag (key, enabled, config) VALUES
  ('price_drop_alerts',    false, '{"window_days": 30, "max_per_run": 500}'::jsonb),
  ('back_in_stock_alerts', false, '{"max_per_run": 500}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- ─────────────────────────────────────────────────────────────────────────
-- What a buyer asked to be told about.
--
-- One row per (buyer, alert type, offer, currency) that is live. There is
-- deliberately no "notify me about everything" row: an alert this system can
-- send has to name the thing it is about, because that is what makes the
-- request specific enough to act on and to show a regulator.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_alert_subscription (
  id                      text PRIMARY KEY,
  customer_id             text NOT NULL,
  alert_type              text NOT NULL,
  offer_id                text NOT NULL,
  -- Carried for the message only; the price and the stock are read per OFFER,
  -- which is the thing inventory and price rules are actually attached to.
  variant_id              text,
  currency_code           text NOT NULL,

  -- PRICE_DROP only: the effective price at the moment the buyer subscribed,
  -- in centavos. A drop is measured against THIS, not against a client's idea
  -- of the price, and not against history — history's job is the claim, not
  -- the detection.
  subscribed_price_minor  bigint,

  -- BACK_IN_STOCK only: the last KNOWN stock state. 🔑 There is no 'UNKNOWN'
  -- value, on purpose. A read that cannot establish stock leaves this column
  -- untouched, so a failed inventory read can neither clear the memory that
  -- the offer was out of stock nor present itself as a restock.
  stock_state             text,
  -- The instant the state last CHANGED. This is the identity of a restock, and
  -- it is what the dedupe key for a back-in-stock alert is built from.
  stock_state_at          timestamptz,

  created_at              timestamptz NOT NULL DEFAULT now(),
  cancelled_at            timestamptz,

  CONSTRAINT ubid_as_type_ck CHECK (alert_type IN ('PRICE_DROP','BACK_IN_STOCK')),
  CONSTRAINT ubid_as_currency_ck CHECK (currency_code = lower(currency_code) AND length(currency_code) = 3),
  CONSTRAINT ubid_as_stock_state_ck CHECK (stock_state IS NULL OR stock_state IN ('IN','OUT')),
  -- Each alert type carries exactly the state its own decision needs, and none
  -- of the other's. A PRICE_DROP row with a stock state would be a second,
  -- unmaintained copy of inventory; a BACK_IN_STOCK row with a price would
  -- invite a drop claim nobody measured.
  CONSTRAINT ubid_as_shape_ck CHECK (
    (alert_type = 'PRICE_DROP'
       AND subscribed_price_minor IS NOT NULL AND subscribed_price_minor > 0
       AND stock_state IS NULL AND stock_state_at IS NULL)
 OR (alert_type = 'BACK_IN_STOCK'
       AND subscribed_price_minor IS NULL
       AND stock_state IS NOT NULL AND stock_state_at IS NOT NULL)
  )
);

-- One live subscription per buyer per thing. A buyer who taps "notify me"
-- twice has asked once.
CREATE UNIQUE INDEX IF NOT EXISTS ubid_as_live_idx
  ON ubid_alert_subscription (customer_id, alert_type, offer_id, currency_code)
  WHERE cancelled_at IS NULL;

CREATE INDEX IF NOT EXISTS ubid_as_due_idx
  ON ubid_alert_subscription (alert_type, offer_id)
  WHERE cancelled_at IS NULL;

-- ─────────────────────────────────────────────────────────────────────────
-- 🔑 THE OPT-OUT. One column, and the timestamp that evidences the act.
--
-- Absent row means "never withdrawn", NOT "consented to anything": the thing
-- that was consented to is the subscription. Withdrawal is global across uBid
-- alerts rather than per subscription, because the only withdrawal a buyer can
-- reliably perform from a mail footer is "stop all of this", and ADR-011's
-- reading of RA 10173 is that withdrawal must be as easy as the grant.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_alert_preference (
  customer_id       text PRIMARY KEY,
  alerts_opted_out  boolean NOT NULL DEFAULT false,
  opted_out_at      timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now(),

  -- A withdrawal with no time is not evidence of anything, and a timestamp
  -- left behind after opting back in would make a live buyer look withdrawn.
  CONSTRAINT ubid_ap_evidence_ck CHECK (
    (alerts_opted_out IS TRUE  AND opted_out_at IS NOT NULL)
 OR (alerts_opted_out IS FALSE AND opted_out_at IS NULL)
  )
);

-- ─────────────────────────────────────────────────────────────────────────
-- Every alert uBid DECIDED to send. Written BEFORE the notification module is
-- called, inside its own statement, so the decision survives a delivery
-- failure and a redelivery cannot become a second message.
--
-- 🔑 This is the dedupe. `dedupe_key` names the MOVEMENT, not the moment:
--   PRICE_DROP     ubid-alert:PRICE_DROP:<subscription>:<currency>:<now_minor>
--   BACK_IN_STOCK  ubid-alert:BACK_IN_STOCK:<subscription>:<stock_state_at>
-- so a price that sits at its new level, or a restock seen by four workers,
-- produces one row and one message. A further drop, or a genuine
-- out-and-back-in, produces a different key and is allowed to speak again.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_alert_notification (
  id               bigserial PRIMARY KEY,
  dedupe_key       text NOT NULL UNIQUE,
  subscription_id  text NOT NULL REFERENCES ubid_alert_subscription (id),
  customer_id      text NOT NULL,
  alert_type       text NOT NULL,
  offer_id         text NOT NULL,
  currency_code    text,

  -- PRICE_DROP. `now_minor` is what uBid would charge at the moment of the
  -- decision. `was_minor` and `discount_pct` come from C-12's
  -- `substantiateDiscount` or they are both absent — there is no third state
  -- in which a percentage was computed here.
  was_minor        bigint,
  now_minor        bigint,
  discount_pct     integer,

  -- BACK_IN_STOCK. A known, positive number of sellable units. Never 0, never
  -- null on a back-in-stock row: "0 are available again" is not a restock, and
  -- "an unknown number are available again" is not a fact.
  stock_available  bigint,

  claimed_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_an_type_ck CHECK (alert_type IN ('PRICE_DROP','BACK_IN_STOCK')),
  CONSTRAINT ubid_an_currency_ck CHECK (
    currency_code IS NULL OR (currency_code = lower(currency_code) AND length(currency_code) = 3)
  ),
  -- C-12's three refusals, in DDL. Both numbers or neither; a reference price
  -- has to be a price the current one is a reduction FROM; and a cut that
  -- rounds to nothing is not a sale.
  CONSTRAINT ubid_an_claim_ck CHECK (
    (was_minor IS NULL AND discount_pct IS NULL)
 OR (was_minor IS NOT NULL AND discount_pct IS NOT NULL
       AND now_minor IS NOT NULL AND was_minor > now_minor AND discount_pct > 0)
  ),
  CONSTRAINT ubid_an_shape_ck CHECK (
    (alert_type = 'PRICE_DROP'
       AND now_minor IS NOT NULL AND now_minor >= 0
       AND stock_available IS NULL)
 OR (alert_type = 'BACK_IN_STOCK'
       AND stock_available IS NOT NULL AND stock_available > 0
       AND was_minor IS NULL AND discount_pct IS NULL AND now_minor IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS ubid_an_subscription_idx
  ON ubid_alert_notification (subscription_id, claimed_at DESC);
CREATE INDEX IF NOT EXISTS ubid_an_customer_idx
  ON ubid_alert_notification (customer_id, claimed_at DESC);

-- Append-only, like the rewards ledger and the price history, and for the same
-- reason: a dedupe record that can be edited is not a dedupe record. These
-- RAISE rather than silently returning NULL, because a caller that believes it
-- erased a claim and has not is worse off than one that is refused.
CREATE OR REPLACE FUNCTION ubid_alert_notification_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION
    'ubid_alert_notification is append-only: % on dedupe_key %. A sent alert cannot be unsent.',
    TG_OP, OLD.dedupe_key
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_an_no_update ON ubid_alert_notification;
CREATE TRIGGER ubid_an_no_update
  BEFORE UPDATE ON ubid_alert_notification
  FOR EACH ROW EXECUTE FUNCTION ubid_alert_notification_immutable();

DROP TRIGGER IF EXISTS ubid_an_no_delete ON ubid_alert_notification;
CREATE TRIGGER ubid_an_no_delete
  BEFORE DELETE ON ubid_alert_notification
  FOR EACH ROW EXECUTE FUNCTION ubid_alert_notification_immutable();

COMMIT;
