-- uBid Phase 4 · the flash-deal calendar and "notify me when it starts".
--
-- This migration adds NO new idea of what a deal is. A deal is still a
-- `price_list` with a real `starts_at` and a real `ends_at`, exactly the shape
-- C-9's `createFlashDeal` writes and `effectivePriceFor` reads. There is no
-- "scheduled deal" table here, no duration column, and nothing that could
-- produce a second, disagreeing answer about when a deal begins:
--
--   ⛔ NO DURATION IS STORED ANYWHERE. A duration plus a "started" flag is how
--      a timer learns to restart. The calendar derives everything from the two
--      instants the deal already carries, so asked twice it answers twice the
--      same, and a deal cannot be made to begin again by any write in here.
--
-- Two tables are added, and both are about a PROMISE TO A BUYER rather than
-- about the deal:
--
--   1. `ubid_deal_start_subscription` — "tell me when this one starts".
--      One live row per (buyer, deal). Asking twice is asking once.
--
--   2. `ubid_deal_start_notification` — the claim. 🔑 DEDUPE IS A UNIQUE
--      CONSTRAINT, never an application check, for the same reason as
--      `ubid_alert_notification` (2026-12-25-ubid-alerts.sql): Medusa v2 runs a
--      scheduled job on EVERY worker, so two workers deciding the same start at
--      the same microsecond is the normal case. An application check loses that
--      race; the index does not.
--
--      There are TWO uniques here, and the second is deliberate:
--        · `dedupe_key` names the START INSTANT, so four workers seeing one
--          start write one row.
--        · `subscription_id` is unique OUTRIGHT, so a seller who edits
--          `starts_at` after the fact cannot make one buyer be told twice that
--          one deal is starting. "Notify me when it starts" is a one-shot
--          promise; once kept, the subscription is spent.
--
--      `started_at` is the deal's OWN `starts_at`, to the millisecond — never
--      the instant the job happened to run. A claim is evidence of which start
--      was announced, and `now()` would make every run look like a new one.
--
-- 🚨 OPT-OUT IS NOT RE-IMPLEMENTED HERE. These alerts are read through
-- `ubid_alert_preference` (the alerts migration), checked before any evaluation
-- and failing CLOSED. A second withdrawal table would mean a buyer who opted
-- out of uBid's alerts still being mailed by this one, which is the failure
-- ADR-011 §3 is about. The guard below refuses to apply without it rather than
-- leaving this lane silently unwithdrawable.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.ubid_engagement_flag') IS NULL THEN
    RAISE EXCEPTION
      'ubid_engagement_flag is missing — apply 2026-12-25-ubid-engagement.sql before this migration';
  END IF;
  IF to_regclass('public.ubid_alert_preference') IS NULL THEN
    RAISE EXCEPTION
      'ubid_alert_preference is missing — apply 2026-12-25-ubid-alerts.sql first; deal-start alerts read their opt-out from it and must not run without one';
  END IF;
END
$$;

-- ─────────────────────────────────────────────────────────────────────────
-- Flags. Both default OFF: a calendar nobody switched on shows nothing, and an
-- alert class nobody switched on sends nothing and reads no rows to decide it.
--
-- `window_hours` is how far AHEAD the calendar looks for upcoming deals, and
-- how far ahead it looks for the end of a running one. It is a horizon, not a
-- duration — it never reaches a buyer and nothing counts down from it.
-- ─────────────────────────────────────────────────────────────────────────
INSERT INTO ubid_engagement_flag (key, enabled, config) VALUES
  ('deal_calendar',      false, '{"window_hours": 168, "limit": 24}'::jsonb),
  ('deal_start_alerts',  false, '{"max_per_run": 500}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- ─────────────────────────────────────────────────────────────────────────
-- What a buyer asked to be told about.
--
-- The row names ONE deal. There is deliberately no "notify me about every
-- upcoming deal" row: an alert has to name the thing it is about for the
-- request to be specific enough to act on, and for the resulting message to be
-- something uBid can show it was asked for.
--
-- ⛔ No `starts_at` copy lives here. A denormalised start time is a second
-- answer to "when does this begin", and the moment a seller moves the window
-- the two disagree — with the copy being the one the notification fires from.
-- The decision re-reads `price_list` every pass instead.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_deal_start_subscription (
  id             text PRIMARY KEY,
  customer_id    text NOT NULL,
  -- The deal. `price_list.id`, the same identifier the countdown route takes.
  price_list_id  text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  cancelled_at   timestamptz
);

-- One live watch per buyer per deal. A buyer who taps "notify me" twice has
-- asked once, and the repository returns the existing row rather than erroring.
CREATE UNIQUE INDEX IF NOT EXISTS ubid_dss_live_idx
  ON ubid_deal_start_subscription (customer_id, price_list_id)
  WHERE cancelled_at IS NULL;

CREATE INDEX IF NOT EXISTS ubid_dss_due_idx
  ON ubid_deal_start_subscription (price_list_id)
  WHERE cancelled_at IS NULL;

CREATE INDEX IF NOT EXISTS ubid_dss_customer_idx
  ON ubid_deal_start_subscription (customer_id, created_at DESC);

-- ─────────────────────────────────────────────────────────────────────────
-- Every start uBid DECIDED to announce.
--
-- Written BEFORE anything is handed to the notification module, in its own
-- statement, so the decision survives a delivery failure and a redelivery can
-- never become a second message. (Medusa's notification module writes its own
-- row in a committed transaction before attempting the provider and flips it to
-- `failure` in a `finally`, so the delivery outcome is recorded there.)
--
-- 🔑 `dedupe_key` names the MOVEMENT, not the moment:
--      ubid-deal-start:<subscription>:<the deal's own starts_at, ISO, with ms>
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_deal_start_notification (
  id               bigserial PRIMARY KEY,
  dedupe_key       text NOT NULL UNIQUE,
  subscription_id  text NOT NULL REFERENCES ubid_deal_start_subscription (id),
  customer_id      text NOT NULL,
  price_list_id    text NOT NULL,

  -- The deal's own start instant, to the millisecond. ⛔ NOT the run's clock:
  -- a claim has to say WHICH start it announced, and `now()` would make every
  -- pass look like a fresh one.
  started_at       timestamptz NOT NULL,
  -- The deal's own end instant, carried so an audit can see the window that was
  -- announced without re-reading a `price_list` the seller may since have ended.
  ends_at          timestamptz NOT NULL,

  claimed_at       timestamptz NOT NULL DEFAULT now(),

  -- A deal that ends before it starts is not a window, and nothing may be
  -- announced about it. Refused in DDL so a caller that skips the check cannot
  -- persist the claim.
  CONSTRAINT ubid_dsn_window_ck CHECK (ends_at > started_at),

  -- 🔑 ONE START PER WATCH, EVER. The dedupe key stops a race; this stops a
  -- rescheduled deal from notifying the same buyer about a second "start".
  CONSTRAINT ubid_dsn_once_per_subscription UNIQUE (subscription_id)
);

CREATE INDEX IF NOT EXISTS ubid_dsn_customer_idx
  ON ubid_deal_start_notification (customer_id, claimed_at DESC);
CREATE INDEX IF NOT EXISTS ubid_dsn_deal_idx
  ON ubid_deal_start_notification (price_list_id, claimed_at DESC);

-- Append-only, like the rewards ledger, the price history and the alert
-- claims, and for the same reason: a dedupe record that can be edited is not a
-- dedupe record. These RAISE rather than silently returning NULL, because a
-- caller that believes it erased a claim and has not is worse off than one that
-- is refused outright.
CREATE OR REPLACE FUNCTION ubid_deal_start_notification_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION
    'ubid_deal_start_notification is append-only: % on dedupe_key %. An announced start cannot be unannounced.',
    TG_OP, OLD.dedupe_key
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_dsn_no_update ON ubid_deal_start_notification;
CREATE TRIGGER ubid_dsn_no_update
  BEFORE UPDATE ON ubid_deal_start_notification
  FOR EACH ROW EXECUTE FUNCTION ubid_deal_start_notification_immutable();

DROP TRIGGER IF EXISTS ubid_dsn_no_delete ON ubid_deal_start_notification;
CREATE TRIGGER ubid_dsn_no_delete
  BEFORE DELETE ON ubid_deal_start_notification
  FOR EACH ROW EXECUTE FUNCTION ubid_deal_start_notification_immutable();

COMMIT;
