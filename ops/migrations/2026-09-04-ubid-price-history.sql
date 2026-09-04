-- C-12 · Price history recorder.
--
-- Every price uBid has ever shown, recorded, so any claim about a discount is
-- backed by a price someone could actually have paid.
--
-- 🔑 Capture is a DATABASE TRIGGER, not application code. There are ~10 write
-- paths across packages/core workflows and apps/api, and the pricing module
-- also writes on its own — this lane has already seen it delete a seller's
-- price by itself. A recorder that lives in the application would miss exactly
-- the writes nobody remembered to instrument.
--
-- 🔑 The trigger must never fail a legitimate price write. It does one INSERT
-- of values it already has in hand: no lookups, no joins, no subqueries.

BEGIN;

CREATE TABLE IF NOT EXISTS ubid_price_history (
  id              bigserial PRIMARY KEY,
  price_id        text NOT NULL,
  price_set_id    text,
  price_list_id   text,
  currency_code   text NOT NULL,
  -- Integer minor units, the same convention the money core uses. Medusa
  -- stores `amount` as numeric; a price of 1234.00 is 123400 centavos.
  amount_minor    bigint,
  min_quantity    numeric,
  max_quantity    numeric,
  rules_count     integer,
  -- What kind of event this row records.
  --   BASELINE — the state at the moment recording began. NOT an observed
  --              change: it is the honest statement "this is where history
  --              starts", so nothing before it is ever claimed.
  --   CREATED / UPDATED / DELETED — observed transitions.
  change_type     text NOT NULL,
  -- The previous amount, when there was one. Kept alongside rather than
  -- derived, so a single row answers "what did it change from" without
  -- needing the row before it to still exist.
  previous_amount_minor bigint,
  observed_at     timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_ph_change_ck
    CHECK (change_type IN ('BASELINE','CREATED','UPDATED','DELETED')),
  -- A recorded price is either a real amount or an explicit deletion. A NULL
  -- amount on a live price would be a hole in the history.
  CONSTRAINT ubid_ph_amount_ck
    CHECK (change_type = 'DELETED' OR amount_minor IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS ubid_ph_price_idx ON ubid_price_history (price_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS ubid_ph_set_idx   ON ubid_price_history (price_set_id, currency_code, observed_at DESC);
CREATE INDEX IF NOT EXISTS ubid_ph_list_idx  ON ubid_price_history (price_list_id) WHERE price_list_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ubid_ph_time_idx  ON ubid_price_history (observed_at);

-- ─────────────────────────────────────────────────────────────────────────
-- History is append-only. The same discipline as the ledger, for the same
-- reason: a discount claim is only as trustworthy as the record behind it,
-- and a record that can be edited proves nothing.
-- ─────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ubid_price_history_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ubid_price_history is append-only (attempted %)', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_ph_no_update ON ubid_price_history;
CREATE TRIGGER ubid_ph_no_update BEFORE UPDATE ON ubid_price_history
  FOR EACH ROW EXECUTE FUNCTION ubid_price_history_immutable();

DROP TRIGGER IF EXISTS ubid_ph_no_delete ON ubid_price_history;
CREATE TRIGGER ubid_ph_no_delete BEFORE DELETE ON ubid_price_history
  FOR EACH ROW EXECUTE FUNCTION ubid_price_history_immutable();

-- ─────────────────────────────────────────────────────────────────────────
-- The recorder.
--
-- Minor units are derived with round(), not trunc(): a price stored as
-- 1234.005 is a price someone was shown, and truncating would record a
-- centavo that was never charged.
-- ─────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ubid_record_price_change() RETURNS trigger AS $$
DECLARE
  v_change text;
  v_prev   bigint;
  v_amount bigint;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_change := 'CREATED';
    v_prev := NULL;
    v_amount := round(NEW.amount * 100);

  ELSIF TG_OP = 'UPDATE' THEN
    -- Medusa soft-deletes. A row gaining deleted_at is a price being
    -- withdrawn, which is a history event in its own right — without this it
    -- would look like the price simply stopped changing.
    IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL THEN
      v_change := 'DELETED';
      v_prev := round(OLD.amount * 100);
      v_amount := NULL;
    ELSIF NEW.amount IS DISTINCT FROM OLD.amount
       OR NEW.price_list_id IS DISTINCT FROM OLD.price_list_id
       OR NEW.min_quantity IS DISTINCT FROM OLD.min_quantity
       OR NEW.max_quantity IS DISTINCT FROM OLD.max_quantity THEN
      v_change := 'UPDATED';
      v_prev := round(OLD.amount * 100);
      v_amount := round(NEW.amount * 100);
    ELSE
      -- A write that changed nothing a buyer could see is not history.
      RETURN NULL;
    END IF;

  ELSE -- DELETE
    v_change := 'DELETED';
    v_prev := round(OLD.amount * 100);
    v_amount := NULL;
  END IF;

  INSERT INTO ubid_price_history (
    price_id, price_set_id, price_list_id, currency_code, amount_minor,
    min_quantity, max_quantity, rules_count, change_type, previous_amount_minor
  ) VALUES (
    COALESCE(NEW.id, OLD.id),
    COALESCE(NEW.price_set_id, OLD.price_set_id),
    COALESCE(NEW.price_list_id, OLD.price_list_id),
    COALESCE(NEW.currency_code, OLD.currency_code),
    v_amount,
    COALESCE(NEW.min_quantity, OLD.min_quantity),
    COALESCE(NEW.max_quantity, OLD.max_quantity),
    COALESCE(NEW.rules_count, OLD.rules_count),
    v_change,
    v_prev
  );
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- 🔑 Recording must never break selling. A lost history row is a gap we can
  -- see and reconcile; a failed price write is a seller who cannot trade.
  -- The reconciliation sweep exists precisely to detect what this swallowed.
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_price_recorder_ins ON price;
CREATE TRIGGER ubid_price_recorder_ins AFTER INSERT ON price
  FOR EACH ROW EXECUTE FUNCTION ubid_record_price_change();

DROP TRIGGER IF EXISTS ubid_price_recorder_upd ON price;
CREATE TRIGGER ubid_price_recorder_upd AFTER UPDATE ON price
  FOR EACH ROW EXECUTE FUNCTION ubid_record_price_change();

DROP TRIGGER IF EXISTS ubid_price_recorder_del ON price;
CREATE TRIGGER ubid_price_recorder_del AFTER DELETE ON price
  FOR EACH ROW EXECUTE FUNCTION ubid_record_price_change();

COMMIT;
