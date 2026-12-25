-- D-1 · Wanted — moderation, takedown and volume caps.
--
-- The Wanted board shipped with no remedy for abuse: no cap on how many posts
-- one account may hold open, no cap on how many times one seller may answer the
-- same post, and no state an operator could write to take a post down. The only
-- remedy was psql against production, which is not a remedy — it is an outage
-- with a keyboard attached.
--
-- Additive to 2026-12-25-ubid-wanted.sql, which is NOT edited: that file has run
-- against the dev database already and a migration that is rewritten after it
-- has run is a migration nobody can reason about. Everything here is written so
-- a re-run is a no-op (DROP CONSTRAINT IF EXISTS before ADD, CREATE OR REPLACE,
-- DROP TRIGGER IF EXISTS, ADD COLUMN IF NOT EXISTS).
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHY THE CAPS ARE TRIGGERS AND NOT CHECK CONSTRAINTS
--
-- Both caps are counts over OTHER rows, and a CHECK may not contain a subquery:
-- the only DDL that can express "at most N rows satisfying this predicate" is a
-- trigger. The unique index the first migration added (`ubid_wr_one_active_uk`)
-- bounds CONCURRENCY — one ACTIVE response per seller per post — and nothing
-- else: the seller answers, the buyer DECLINEs, and the slot is free again. The
-- buyer then sees every declined row, so the loop "respond → declined →
-- respond" was unbounded harassment with a unique index sitting on top of it
-- claiming to prevent exactly that.
--
-- The library also carries these counts in the INSERT statements themselves
-- (see apps/api/src/lib/ubid-wanted/repo.ts), so the API answers 409 without
-- relying on an exception. Two layers, neither trusting the other — the same
-- discipline the money rules already follow here. The triggers are the layer a
-- psql session, an importer or a future handler cannot skip.
--
-- The caps are deliberately low. A buyer with eleven simultaneous open wants is
-- not a buyer, and a seller who needs a fourth attempt at one post is not
-- negotiating.
-- ─────────────────────────────────────────────────────────────────────────

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────
-- A state an operator can write.
--
-- The first migration refused to declare one on the grounds that nothing could
-- reach it. That is now false in the only way that matters: `removePostByOperator`
-- and `removeResponseByOperator` exist, and without a REMOVED state they would
-- have to DELETE — which destroys the evidence of the abuse along with the row
-- and silently re-opens the poster's cap.
--
-- REMOVED is terminal and is NOT a buyer transition: `closePostForCustomer` and
-- `updatePostForCustomer` both carry `status = 'OPEN'`, so a removed post cannot
-- be reopened, edited, closed or answered by anyone.
-- ─────────────────────────────────────────────────────────────────────────
ALTER TABLE ubid_wanted_post
  ADD COLUMN IF NOT EXISTS removed_at     timestamptz,
  ADD COLUMN IF NOT EXISTS removed_reason text;

ALTER TABLE ubid_wanted_post DROP CONSTRAINT IF EXISTS ubid_wp_status_ck;
ALTER TABLE ubid_wanted_post ADD CONSTRAINT ubid_wp_status_ck
  CHECK (status IN ('OPEN','CLOSED','FULFILLED','REMOVED'));

-- A removed row without a removal timestamp is a row nobody can audit, and a
-- timestamp without the status is a post that was taken down and is still on the
-- board.
ALTER TABLE ubid_wanted_post DROP CONSTRAINT IF EXISTS ubid_wp_removed_ts_ck;
ALTER TABLE ubid_wanted_post ADD CONSTRAINT ubid_wp_removed_ts_ck
  CHECK ((status = 'REMOVED') = (removed_at IS NOT NULL));

ALTER TABLE ubid_wanted_response
  ADD COLUMN IF NOT EXISTS removed_at     timestamptz,
  ADD COLUMN IF NOT EXISTS removed_reason text;

ALTER TABLE ubid_wanted_response DROP CONSTRAINT IF EXISTS ubid_wr_status_ck;
ALTER TABLE ubid_wanted_response ADD CONSTRAINT ubid_wr_status_ck
  CHECK (status IN ('ACTIVE','WITHDRAWN','ACCEPTED','DECLINED','REMOVED'));

ALTER TABLE ubid_wanted_response DROP CONSTRAINT IF EXISTS ubid_wr_removed_ts_ck;
ALTER TABLE ubid_wanted_response ADD CONSTRAINT ubid_wr_removed_ts_ck
  CHECK ((status = 'REMOVED') = (removed_at IS NOT NULL));

-- The two timestamp biconditionals have to admit REMOVED, because a response is
-- usually taken down from some earlier state: an ACCEPTED row carries
-- `answered_at` and a WITHDRAWN row carries `withdrawn_at`, and both must keep
-- it. The original rule still holds exactly as written for every row that is not
-- REMOVED — the clause is widened by one state, not relaxed.
ALTER TABLE ubid_wanted_response DROP CONSTRAINT IF EXISTS ubid_wr_withdrawn_ts_ck;
ALTER TABLE ubid_wanted_response ADD CONSTRAINT ubid_wr_withdrawn_ts_ck
  CHECK (status = 'REMOVED' OR (status = 'WITHDRAWN') = (withdrawn_at IS NOT NULL));

ALTER TABLE ubid_wanted_response DROP CONSTRAINT IF EXISTS ubid_wr_answered_ts_ck;
ALTER TABLE ubid_wanted_response ADD CONSTRAINT ubid_wr_answered_ts_ck
  CHECK (
    status = 'REMOVED'
    OR (status IN ('ACCEPTED','DECLINED')) = (answered_at IS NOT NULL)
  );

-- ─────────────────────────────────────────────────────────────────────────
-- Free text has a length here as well as in the validator.
--
-- The library caps title at 140 and description/message at 2000. The schema said
-- nothing, so a direct writer could store a megabyte of text that every seller's
-- browse would then have to carry. "The constraint lives in DDL" was overstated
-- for exactly the three columns a flooder types into.
-- ─────────────────────────────────────────────────────────────────────────
ALTER TABLE ubid_wanted_post DROP CONSTRAINT IF EXISTS ubid_wp_title_len_ck;
ALTER TABLE ubid_wanted_post ADD CONSTRAINT ubid_wp_title_len_ck
  CHECK (length(title) <= 140);

ALTER TABLE ubid_wanted_post DROP CONSTRAINT IF EXISTS ubid_wp_description_len_ck;
ALTER TABLE ubid_wanted_post ADD CONSTRAINT ubid_wp_description_len_ck
  CHECK (description IS NULL OR length(description) <= 2000);

ALTER TABLE ubid_wanted_response DROP CONSTRAINT IF EXISTS ubid_wr_message_len_ck;
ALTER TABLE ubid_wanted_response ADD CONSTRAINT ubid_wr_message_len_ck
  CHECK (message IS NULL OR length(message) <= 2000);

-- `= lower(…) AND length(…) = 3` accepts 'ph ' and '12$'. The validator's regex
-- does not, so the two layers disagreed about what a currency code is.
ALTER TABLE ubid_wanted_post DROP CONSTRAINT IF EXISTS ubid_wp_currency_lower_ck;
ALTER TABLE ubid_wanted_post ADD CONSTRAINT ubid_wp_currency_lower_ck
  CHECK (budget_currency_code IS NULL OR budget_currency_code ~ '^[a-z]{3}$');

ALTER TABLE ubid_wanted_response DROP CONSTRAINT IF EXISTS ubid_wr_currency_lower_ck;
ALTER TABLE ubid_wanted_response ADD CONSTRAINT ubid_wr_currency_lower_ck
  CHECK (offered_currency_code IS NULL OR offered_currency_code ~ '^[a-z]{3}$');

-- ─────────────────────────────────────────────────────────────────────────
-- The caps.
--
-- Keep these numbers in step with MAX_OPEN_POSTS_PER_CUSTOMER,
-- MAX_POSTS_PER_HOUR_PER_CUSTOMER and MAX_RESPONSES_PER_SELLER_PER_POST in
-- apps/api/src/lib/ubid-wanted/validate.ts. The unit suite inserts past each cap
-- through the library AND through raw SQL, so a drift between the two numbers
-- fails the suite rather than quietly leaving one layer laxer than the other.
--
-- ERRCODE 23514 (check_violation) is raised deliberately: the library maps it to
-- the same WantedConflict a unique violation produces, so a capped caller gets
-- 409 rather than a 500 whichever layer stopped them.
-- ─────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ubid_wanted_post_cap() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  open_posts  integer;
  recent      integer;
BEGIN
  IF NEW.status = 'OPEN' THEN
    SELECT count(*) INTO open_posts
      FROM ubid_wanted_post
     WHERE customer_id = NEW.customer_id AND status = 'OPEN' AND id <> NEW.id;
    IF open_posts >= 10 THEN
      RAISE EXCEPTION
        'ubid_wp_open_cap: a buyer may hold at most 10 open wanted posts'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- Closing a post and posting again is otherwise an unbounded way to sit at the
  -- top of a board every seller reads `ORDER BY created_at DESC`.
  SELECT count(*) INTO recent
    FROM ubid_wanted_post
   WHERE customer_id = NEW.customer_id
     AND created_at > now() - interval '1 hour'
     AND id <> NEW.id;
  IF recent >= 20 THEN
    RAISE EXCEPTION
      'ubid_wp_hourly_cap: a buyer may post at most 20 wanted posts per hour'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END $$;

-- AFTER, not BEFORE. A BEFORE ROW trigger's count cannot see the other rows of
-- its own statement, so `INSERT … SELECT generate_series(1, 500)` would pass the
-- cap five hundred times over — which is precisely the flooding shape. An AFTER
-- ROW trigger runs once the statement's rows are visible, so a batch is counted
-- as a batch and the whole statement rolls back.
DROP TRIGGER IF EXISTS ubid_wanted_post_cap_tg ON ubid_wanted_post;
CREATE TRIGGER ubid_wanted_post_cap_tg
  AFTER INSERT ON ubid_wanted_post
  FOR EACH ROW EXECUTE FUNCTION ubid_wanted_post_cap();

CREATE OR REPLACE FUNCTION ubid_wanted_response_cap() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  prior integer;
BEGIN
  -- ALL statuses, which is the whole point: counting only ACTIVE rows is what
  -- `ubid_wr_one_active_uk` already does, and it is what let the decline loop run
  -- forever.
  SELECT count(*) INTO prior
    FROM ubid_wanted_response
   WHERE post_id = NEW.post_id AND seller_id = NEW.seller_id AND id <> NEW.id;
  IF prior >= 3 THEN
    RAISE EXCEPTION
      'ubid_wr_per_post_cap: a seller may answer one post at most 3 times'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS ubid_wanted_response_cap_tg ON ubid_wanted_response;
CREATE TRIGGER ubid_wanted_response_cap_tg
  AFTER INSERT ON ubid_wanted_response
  FOR EACH ROW EXECUTE FUNCTION ubid_wanted_response_cap();

-- The two counts the caps and the library both run, each as a single index
-- lookup instead of a scan of the customer's or the post's history.
CREATE INDEX IF NOT EXISTS ubid_wp_customer_open_idx
  ON ubid_wanted_post (customer_id) WHERE status = 'OPEN';
CREATE INDEX IF NOT EXISTS ubid_wp_customer_recent_idx
  ON ubid_wanted_post (customer_id, created_at DESC);
-- `ubid_wr_one_active_uk` is partial on ACTIVE, so an all-status count of one
-- seller's answers to one post had no index at all.
CREATE INDEX IF NOT EXISTS ubid_wr_post_seller_idx
  ON ubid_wanted_response (post_id, seller_id);

COMMIT;
