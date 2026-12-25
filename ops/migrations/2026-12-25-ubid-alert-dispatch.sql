-- uBid Phase 10 · dispatching the alerts, and the abandoned-cart reminder.
--
-- ⛔ NOT APPLIED by the agent that wrote it. Review, then apply deliberately.
--
-- Phases 3 and 4 built the deciding and the claiming for price drops, restocks
-- and deal starts (`2026-12-25-ubid-alerts.sql`,
-- `2026-12-25-ubid-deal-calendar.sql`) and nothing ever handed a claimed row to
-- a provider. This migration adds the ONE table those lanes did not already
-- have — the abandoned-cart claim — and the flag that gates it. It adds no
-- "sent" column to anything, and must not: the claim tables are append-only by
-- trigger, and a claim written before delivery already is the record that this
-- movement has been spoken for. A second column saying "and it really went"
-- would be a second opinion that can disagree with the first.
--
-- Three things live here that application code must not be trusted with:
--
--   1. DEDUPE IS A UNIQUE CONSTRAINT. One abandonment, one reminder, however
--      many times the dispatcher runs — because a second claim for the same
--      abandonment collides on `dedupe_key`, and a second claim for the same
--      cart collides on `cart_id`. Medusa v2 schedules a job on EVERY worker,
--      so two passes racing is the normal case, not the exotic one.
--
--   2. A REMINDER MAY NOT CARRY A DISCOUNT. `discount_claimed` exists ONLY so
--      that its CHECK can refuse one. C-12's `substantiateDiscount` is the only
--      thing in this build allowed to produce a "was" or a percentage, and it
--      is not consulted on the abandoned-cart path at all — there is no price
--      movement here to substantiate, only a cart that was left. A future
--      caller that wants to sweeten a reminder with "10% off if you come back"
--      is refused by the database rather than by a code review.
--
--   3. ONLY A KNOWN CUSTOMER IS REMINDED. `customer_id` is NOT NULL. The
--      withdrawal column this build has (`ubid_alert_preference.customer_id`,
--      from the Phase 3 migration) is keyed on a customer; a guest cart's email
--      has no row that could record a withdrawal and no account from which to
--      perform one. 🚨 ADR-011 §F-43 records that this build has NO consent
--      artefact of any kind, so a guest address given to complete a checkout is
--      not an address uBid may market to. The NOT NULL is that refusal in DDL.

BEGIN;

-- Both dependencies, named, so a half-applied migration is impossible rather
-- than merely unlikely.
DO $$
BEGIN
  IF to_regclass('public.ubid_engagement_flag') IS NULL THEN
    RAISE EXCEPTION
      'ubid_engagement_flag is missing — apply 2026-12-25-ubid-engagement.sql before this migration';
  END IF;
  IF to_regclass('public.ubid_alert_preference') IS NULL THEN
    RAISE EXCEPTION
      'ubid_alert_preference is missing — apply 2026-12-25-ubid-alerts.sql before this migration. '
      'The dispatcher reads the opt-out before it claims anything, and a dispatcher that cannot '
      'read a withdrawal must not be installed.';
  END IF;
END
$$;

-- ─────────────────────────────────────────────────────────────────────────
-- The flag. Default OFF, like every other alert class: a reminder nobody
-- switched on must send nothing, and `flagFor` already fails closed on a
-- missing row.
--
-- 🔑 `max_age_hours` is the bound this build needs most. On 2026-12-25 this
-- database held 158 open carts, of which 154 were last touched more than 30
-- days ago — 119 of them carry line items and date from the 2026-09-02 fixture
-- load. An unbounded "cart with items, not completed, idle for a day" query
-- matches every one of them, so the first pass after this flag is switched on
-- would mail 119 people about a cart from three and a half months ago. The
-- upper bound is what makes the first pass safe; `idle_hours` only decides how
-- soon a reminder is allowed, not how old a cart may be.
-- ─────────────────────────────────────────────────────────────────────────
INSERT INTO ubid_engagement_flag (key, enabled, config) VALUES
  ('abandoned_cart_reminders', false,
   '{"idle_hours": 24, "max_age_hours": 168, "max_per_run": 200}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- ─────────────────────────────────────────────────────────────────────────
-- Every reminder uBid DECIDED to send. Written BEFORE the notification module
-- is called, in its own statement, so the decision survives a delivery failure
-- and a redelivery cannot become a second message.
--
-- 🔑 `dedupe_key` names the ABANDONMENT, not the moment:
--      ubid-cart-reminder:<cart>:<last activity, ISO with ms>
--    so a dispatcher running every five minutes for a week builds that same key
--    two thousand times and claims once. `cart_id` is additionally unique, so
--    even a buyer who touches the cart again (moving `last_activity_at`, and so
--    the key) is reminded about that cart exactly once, ever. That second
--    unique is deliberately NOT swallowed by ON CONFLICT — see
--    `abandoned-cart.ts`, which treats it as "already reminded" rather than as
--    a duplicate to shrug off.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_cart_reminder_notification (
  id                bigserial PRIMARY KEY,
  dedupe_key        text NOT NULL UNIQUE,
  cart_id           text NOT NULL,
  -- See note 3 in the header. No guest carts.
  customer_id       text NOT NULL,

  -- Facts about the cart that was left, as read on the pass that claimed. Not
  -- a copy of a price and not a total: the reminder says what is in the cart,
  -- never what it costs, so there is no stale money in this row to be wrong
  -- about later.
  item_count        integer NOT NULL,
  last_activity_at  timestamptz NOT NULL,

  -- ⛔ Note 2. The column exists so the CHECK can refuse.
  discount_claimed  boolean NOT NULL DEFAULT false,

  claimed_at        timestamptz NOT NULL DEFAULT now(),

  -- A reminder about an empty cart is a reminder about nothing.
  CONSTRAINT ubid_crn_items_ck CHECK (item_count > 0),
  CONSTRAINT ubid_crn_no_discount_ck CHECK (discount_claimed IS FALSE)
);

-- One reminder per cart, ever. Structural, not a convention.
CREATE UNIQUE INDEX IF NOT EXISTS ubid_crn_once_per_cart
  ON ubid_cart_reminder_notification (cart_id);

CREATE INDEX IF NOT EXISTS ubid_crn_customer_idx
  ON ubid_cart_reminder_notification (customer_id, claimed_at DESC);

-- Append-only, like `ubid_alert_notification` and the rewards ledger, and for
-- the same reason: a dedupe record that can be edited is not a dedupe record.
-- These RAISE rather than silently returning NULL, because a caller that
-- believes it erased a claim and has not is worse off than one that is refused.
CREATE OR REPLACE FUNCTION ubid_cart_reminder_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION
    'ubid_cart_reminder_notification is append-only: % on dedupe_key %. A sent reminder cannot be unsent.',
    TG_OP, OLD.dedupe_key
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_crn_no_update ON ubid_cart_reminder_notification;
CREATE TRIGGER ubid_crn_no_update
  BEFORE UPDATE ON ubid_cart_reminder_notification
  FOR EACH ROW EXECUTE FUNCTION ubid_cart_reminder_immutable();

DROP TRIGGER IF EXISTS ubid_crn_no_delete ON ubid_cart_reminder_notification;
CREATE TRIGGER ubid_crn_no_delete
  BEFORE DELETE ON ubid_cart_reminder_notification
  FOR EACH ROW EXECUTE FUNCTION ubid_cart_reminder_immutable();

COMMIT;
