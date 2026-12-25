-- Refuse a SPEND that would drive a rewards balance negative.
--
-- The application checked the balance and then inserted, as two statements with
-- no transaction and no lock. Under READ COMMITTED each concurrent request
-- reads a snapshot that excludes the other's uncommitted row, so two parallel
-- spends of 600 against a balance of 1000 BOTH pass and the balance lands at
-- -200. The balance is a VIEW over the entries, so there was no column for a
-- constraint to protect.
--
-- 🔑 The lock is taken inside the trigger, which runs in the inserting
-- statement's own transaction. pg_advisory_xact_lock therefore serialises
-- spends per (customer, currency) regardless of which pooled connection the
-- caller happened to get — an application-side session lock would not, because
-- the check and the insert can land on different connections.
--
-- It locks only on SPEND. A grant can never overdraw, so crediting stays
-- fully parallel.

BEGIN;

CREATE OR REPLACE FUNCTION ubid_engagement_no_overdraw() RETURNS trigger AS $$
DECLARE
  current_balance bigint;
BEGIN
  IF NEW.entry_type <> 'SPEND' THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext(NEW.customer_id || '/' || NEW.currency_code)
  );

  SELECT COALESCE(sum(amount_minor), 0) INTO current_balance
    FROM ubid_engagement_ledger_entry
   WHERE customer_id = NEW.customer_id
     AND currency_code = NEW.currency_code;

  -- NEW.amount_minor is negative for a SPEND, so adding it is the post-spend
  -- balance.
  IF current_balance + NEW.amount_minor < 0 THEN
    RAISE EXCEPTION
      'rewards balance % cannot cover a spend of % for % (%)',
      current_balance, -NEW.amount_minor, NEW.customer_id, NEW.currency_code
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_engagement_no_overdraw_ck ON ubid_engagement_ledger_entry;
CREATE TRIGGER ubid_engagement_no_overdraw_ck
  BEFORE INSERT ON ubid_engagement_ledger_entry
  FOR EACH ROW EXECUTE FUNCTION ubid_engagement_no_overdraw();

COMMIT;
