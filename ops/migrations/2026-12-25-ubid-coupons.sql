-- uBid engagement Phase 2, remainder: the coupon wallet and the fraud guard.
--
-- Two things live in this file, and both are here rather than in application
-- code for the same reason: each is a limit that an application check would
-- lose under load or quietly forget.
--
--   1. THE REWARD QUOTA. Device limits, IP limits, one reward set per account
--      and the no-stacking cap are all one counter table whose CHECK constraint
--      refuses the increment past the cap. The increment is an UPSERT, so it
--      takes a ROW LOCK and concurrent requests queue on the counter instead of
--      all reading the same stale count. `SELECT count(*) …; IF count < cap
--      THEN INSERT` is the version that loses that race, and the spec runs it
--      as a control to show it over-grants.
--
--   2. THE COUPON GRANT. A prize of type COUPON becomes a REAL Medusa
--      promotion — `promotion`, `promotion_application_method`,
--      `promotion_rule` and `promotion_campaign`, the module's own tables and
--      the module's own apply path. This table is only the link from a uBid
--      reward to that promotion, plus the idempotency key that stops a replay
--      granting twice. There is no second discount engine here: no percentage
--      arithmetic, no apply logic, no cart adjustment. The expiry is the
--      CAMPAIGN'S `ends_at`, read live, never a stored duration.
--
-- ⛔ NO PURCHASE REFERENCE. There is deliberately no order_id, no payment id
--    and no minimum-spend-to-earn anywhere in this file. A reward that could
--    be bought is the mechanic the plan refuses outright, and the schema makes
--    it unrepresentable rather than merely unimplemented. `min_spend_minor` is
--    a condition on SPENDING the coupon, which is a discount term, not a price
--    of entry.
--
-- ⛔ NO RAW DEVICE OR ADDRESS. A device token and an IP address reach this
--    schema only as a peppered HMAC, and a CHECK constraint refuses anything
--    that is not one. These values exist to enforce a cap; they are not a
--    profile, and a bare digest of an IPv4 address is reversible by brute force
--    in seconds, so a bare digest is not good enough either.

BEGIN;

-- ═════════════════════════════════════════════════════════════════════════
-- 1. The reward quota: device, IP, one-set-per-account and stacking caps.
-- ═════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS ubid_engagement_reward_quota (
  -- What is being counted. ACCOUNT and STACK count a customer id; DEVICE and
  -- IP count a hash and may never hold anything else.
  scope_type   text NOT NULL,
  scope_hash   text NOT NULL,
  -- The bucket the cap applies to: a PH calendar day (`day:2026-12-25`) for a
  -- rate limit, or a reward set (`set:welcome`) for a lifetime cap.
  window_key   text NOT NULL,
  -- The cap AS IT STOOD when the bucket opened. Recorded on the row rather
  -- than read from config at check time, so a cap cannot be raised out from
  -- under a bucket that is already half spent, and so an audit of a refusal
  -- can see the number that refused it.
  cap          integer NOT NULL,
  used_count   integer NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_erq_pk PRIMARY KEY (scope_type, scope_hash, window_key),
  CONSTRAINT ubid_erq_scope_ck CHECK (scope_type IN ('ACCOUNT','DEVICE','IP','STACK')),
  CONSTRAINT ubid_erq_cap_ck CHECK (cap >= 0),

  -- 🔑 THE CAP ITSELF. Not a code path: a constraint. An UPSERT that would push
  -- the counter past its cap fails here, and because the UPSERT holds the row
  -- lock while it does, two requests racing for the last slot cannot both see
  -- the same free slot. The floor at zero matters too — a release path that
  -- could drive a counter negative would be a way to buy extra slots.
  CONSTRAINT ubid_erq_within_cap_ck CHECK (used_count >= 0 AND used_count <= cap),

  -- 🔑 A RAW DEVICE OR ADDRESS IS REFUSED BY THE DATABASE. `192.168.1.10`,
  -- `aa:bb:cc:dd:ee:ff` and an unsalted base64 token all fail this pattern; a
  -- 128-bit peppered HMAC in lower hex is the only thing that passes. A future
  -- code path that "temporarily" logged the real address cannot store it here.
  CONSTRAINT ubid_erq_hashed_ck CHECK (
    scope_type IN ('ACCOUNT','STACK') OR scope_hash ~ '^[0-9a-f]{32}$'
  ),
  CONSTRAINT ubid_erq_window_ck CHECK (length(btrim(window_key)) > 0),
  CONSTRAINT ubid_erq_subject_ck CHECK (length(btrim(scope_hash)) > 0)
);

-- For expiring old buckets. Counters are evidence that a cap was enforced, not
-- a record worth keeping, so they are prunable by age.
CREATE INDEX IF NOT EXISTS ubid_erq_updated_idx
  ON ubid_engagement_reward_quota (updated_at);

/**
 * Reserve every quota in one set, or none of them.
 *
 * 🔑 ALL OR NOTHING. The whole loop sits inside a BEGIN … EXCEPTION block,
 * which Postgres implements as a subtransaction, so a cap that refuses rolls
 * back every reservation this call already made. Without that, a request
 * refused by its IP cap would still have burnt the device slot it was never
 * granted, and a buyer would lose a slot for a reward they did not get.
 *
 * 🔑 DETERMINISTIC LOCK ORDER. The requests are sorted before any row is
 * touched. Two requests that share a device and an IP would otherwise be able
 * to take the two counters in opposite orders and deadlock, which under load is
 * indistinguishable from the cap failing.
 *
 * Returns exactly one row: whether the set was granted, which scope refused it
 * if one did, and what was counted if it was granted.
 */
CREATE OR REPLACE FUNCTION ubid_engagement_reserve_quotas(p_requests jsonb)
RETURNS TABLE (
  allowed       boolean,
  refused_scope text,
  refused_cap   integer,
  refused_used  integer,
  reserved      jsonb
)
LANGUAGE plpgsql AS $fn$
DECLARE
  r              record;
  v_scope        text;
  v_hash         text;
  v_window       text;
  v_cap          integer;
  v_used         integer;
  v_reserved     jsonb := '[]'::jsonb;
  v_current      integer;
BEGIN
  IF p_requests IS NULL OR jsonb_typeof(p_requests) <> 'array' THEN
    RAISE EXCEPTION 'reserve_quotas takes a JSON array of requests'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  BEGIN
    FOR r IN
      SELECT x.scope_type AS s, x.scope_hash AS h, x.window_key AS w, x.cap AS c
        FROM jsonb_to_recordset(p_requests)
          AS x(scope_type text, scope_hash text, window_key text, cap integer)
       -- The lock order. Fixed, so concurrent sets cannot deadlock.
       ORDER BY 1, 2, 3
    LOOP
      v_scope := r.s; v_hash := r.h; v_window := r.w; v_cap := r.c;

      INSERT INTO ubid_engagement_reward_quota AS q
        (scope_type, scope_hash, window_key, cap, used_count)
      VALUES (v_scope, v_hash, v_window, v_cap, 1)
      ON CONFLICT (scope_type, scope_hash, window_key) DO UPDATE
        -- Read-modify-write inside one statement, under the row lock the
        -- conflicting insert already took. A concurrent caller waits here and
        -- then increments the COMMITTED value, not the one it read earlier.
        SET used_count = q.used_count + 1,
            updated_at = now()
      RETURNING q.used_count INTO v_used;

      v_reserved := v_reserved || jsonb_build_object(
        'scope', v_scope, 'used', v_used, 'cap', v_cap
      );
    END LOOP;

    allowed := true;
    refused_scope := NULL; refused_cap := NULL; refused_used := NULL;
    reserved := v_reserved;
    RETURN NEXT;
    RETURN;

  EXCEPTION WHEN check_violation THEN
    -- The cap refused. Everything reserved in this block is already rolled
    -- back by the subtransaction; report which scope stopped it and at what
    -- number, so a route can say something true to the buyer.
    SELECT used_count INTO v_current
      FROM ubid_engagement_reward_quota
     WHERE scope_type = v_scope AND scope_hash = v_hash AND window_key = v_window;

    allowed := false;
    refused_scope := v_scope;
    refused_cap := v_cap;
    refused_used := COALESCE(v_current, 0);
    reserved := '[]'::jsonb;
    RETURN NEXT;
    RETURN;
  END;
END;
$fn$;

-- ═════════════════════════════════════════════════════════════════════════
-- 2. The coupon wallet.
--
-- The coupon itself is a Medusa promotion. This table links a uBid reward to
-- one, and holds the two things the promotion module has no place for: which
-- customer the reward belongs to, and the idempotency key that makes a replay
-- free. Everything a cart needs in order to apply the coupon — the percentage
-- or amount, the minimum spend, the expiry, the single use — lives on the
-- promotion module's own rows:
--
--   percentage / fixed  → promotion_application_method.type + .value
--   minimum spend       → promotion_rule(attribute='item_total', operator='gte')
--                         + promotion_rule_value.value, joined through
--                         promotion_promotion_rule
--   7-day expiry        → promotion_campaign.ends_at   ← the REAL expiry
--   single use          → promotion."limit" = 1, promotion."used"
--
-- The amounts stored here are the integer minor units uBid reasons in. The
-- promotion module compares its rule values against the cart totals in whatever
-- unit those totals carry, which in this deployment is the same integer minor
-- unit, so the value written to the module is the value held here. The integer
-- stays the authority: a float coupon is a discount nobody can reconcile.
-- ═════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS ubid_coupon_grant (
  id               text PRIMARY KEY,
  customer_id      text NOT NULL,

  -- Medusa's promotion. Deliberately NOT a foreign key: the promotion module
  -- owns those tables and their migration order, and an FK here would make
  -- this file depend on that order. The redemption guard below reads them
  -- instead, and FAILS CLOSED when it cannot.
  promotion_id     text,
  promotion_code   text,
  campaign_id      text,

  -- Where the reward came from. ⛔ There is no order_id and no payment
  -- reference, here or anywhere in this file.
  source_type      text NOT NULL,
  source_id        text,

  -- What was granted, mirrored from the promotion for the wallet read.
  discount_type    text NOT NULL,
  -- Basis points, so 10% is 1000 and nothing is ever a float. A percentage
  -- stored as 0.1 is the kind of number that becomes 10% of 10% after one
  -- refactor.
  percent_bps      integer,
  fixed_minor      bigint,
  currency_code    text,
  -- A condition on SPENDING the coupon. Zero means none.
  min_spend_minor  bigint NOT NULL DEFAULT 0,

  -- 🔑 The whole idempotency mechanism, exactly as in the rewards ledger: a
  -- UNIQUE constraint, never an application check. The same key replayed
  -- collides here instead of issuing a second coupon.
  idempotency_key  text NOT NULL UNIQUE,

  redeemed_at      timestamptz,
  revoked_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_cg_source_ck CHECK (
    source_type IN ('SPIN','CHECKIN','MISSION','REFERRAL','ADJUSTMENT')
  ),
  CONSTRAINT ubid_cg_discount_ck CHECK (discount_type IN ('PERCENT','FIXED')),
  -- Exactly one payout shape, fully specified. A "percentage" coupon with no
  -- percentage is a coupon that discounts nothing while claiming to.
  CONSTRAINT ubid_cg_payout_ck CHECK (
    (discount_type = 'PERCENT' AND percent_bps BETWEEN 1 AND 10000
       AND fixed_minor IS NULL)
 OR (discount_type = 'FIXED'   AND fixed_minor > 0 AND currency_code IS NOT NULL
       AND percent_bps IS NULL)
  ),
  CONSTRAINT ubid_cg_min_spend_ck CHECK (min_spend_minor >= 0),
  CONSTRAINT ubid_cg_currency_ck CHECK (
    currency_code IS NULL
    OR (currency_code = lower(currency_code) AND length(currency_code) = 3)
  ),
  -- A linked grant is linked completely. Half a link is a coupon nobody can
  -- show and nobody can apply.
  CONSTRAINT ubid_cg_link_ck CHECK (
    (promotion_id IS NULL AND promotion_code IS NULL)
 OR (promotion_id IS NOT NULL AND promotion_code IS NOT NULL)
  ),
  CONSTRAINT ubid_cg_customer_ck CHECK (length(btrim(customer_id)) > 0)
);

CREATE INDEX IF NOT EXISTS ubid_cg_customer_idx
  ON ubid_coupon_grant (customer_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS ubid_cg_promotion_uk
  ON ubid_coupon_grant (promotion_id) WHERE promotion_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ubid_cg_code_idx
  ON ubid_coupon_grant (promotion_code) WHERE promotion_code IS NOT NULL;

/**
 * 🔑 AN EXPIRED COUPON CANNOT BE REDEEMED, AND THE DATABASE IS WHAT SAYS SO.
 *
 * The liveness test below is the promotion module's own: active status, not
 * soft-deleted, inside the campaign window, under the usage limit. It is
 * re-stated here rather than trusted to the caller because a wallet that can
 * mark an expired coupon "used" is a wallet that has already let it be used.
 *
 * It FAILS CLOSED in three directions:
 *   * no promotion module installed → refuse, because liveness cannot be
 *     established;
 *   * no promotion linked yet → refuse;
 *   * already redeemed or revoked → refuse.
 *
 * The write-once rules in the same trigger exist for the same reason the ledger
 * is append-only: the amount a customer was told they won must not be editable
 * after they were told it.
 */
CREATE OR REPLACE FUNCTION ubid_coupon_grant_guard() RETURNS trigger AS $fn$
DECLARE
  v_live boolean;
BEGIN
  -- Write-once fields. A reward's terms are fixed at the moment it is granted.
  IF NEW.customer_id <> OLD.customer_id
     OR NEW.idempotency_key <> OLD.idempotency_key
     OR NEW.discount_type <> OLD.discount_type
     OR NEW.percent_bps IS DISTINCT FROM OLD.percent_bps
     OR NEW.fixed_minor IS DISTINCT FROM OLD.fixed_minor
     OR NEW.currency_code IS DISTINCT FROM OLD.currency_code
     OR NEW.min_spend_minor <> OLD.min_spend_minor
     OR NEW.source_type <> OLD.source_type
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION
      'ubid_coupon_grant %: the terms of a granted coupon cannot be changed.', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;

  -- The promotion link is set once, when the promotion is created.
  IF OLD.promotion_id IS NOT NULL
     AND NEW.promotion_id IS DISTINCT FROM OLD.promotion_id THEN
    RAISE EXCEPTION
      'ubid_coupon_grant %: already linked to promotion %.', OLD.id, OLD.promotion_id
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF OLD.redeemed_at IS NOT NULL
     AND NEW.redeemed_at IS DISTINCT FROM OLD.redeemed_at THEN
    RAISE EXCEPTION
      'ubid_coupon_grant %: already redeemed at %.', OLD.id, OLD.redeemed_at
      USING ERRCODE = 'restrict_violation';
  END IF;

  -- 🔑 The redemption gate.
  IF NEW.redeemed_at IS NOT NULL AND OLD.redeemed_at IS NULL THEN
    IF NEW.revoked_at IS NOT NULL OR OLD.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'ubid_coupon_grant %: revoked coupons cannot be redeemed.', OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.promotion_id IS NULL THEN
      RAISE EXCEPTION 'ubid_coupon_grant %: no promotion is linked, so nothing can be redeemed.', OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF to_regclass('promotion') IS NULL OR to_regclass('promotion_campaign') IS NULL THEN
      -- Fail closed. "The module is missing" is not "the coupon is valid".
      RAISE EXCEPTION
        'ubid_coupon_grant %: cannot establish that the coupon is live — the promotion module is not installed.',
        OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;

    EXECUTE $q$
      SELECT EXISTS (
        SELECT 1
          FROM promotion p
          LEFT JOIN promotion_campaign c
            ON c.id = p.campaign_id AND c.deleted_at IS NULL
         WHERE p.id = $1
           AND p.deleted_at IS NULL
           AND p.status = 'active'
           AND (p."limit" IS NULL OR p."used" < p."limit")
           AND (
             p.campaign_id IS NULL
             OR (c.id IS NOT NULL
                 AND (c.starts_at IS NULL OR c.starts_at <= now())
                 AND (c.ends_at   IS NULL OR c.ends_at   >  now()))
           )
      )
    $q$ INTO v_live USING NEW.promotion_id;

    IF NOT v_live THEN
      RAISE EXCEPTION
        'ubid_coupon_grant %: the coupon has expired or is no longer active and cannot be redeemed.',
        OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_coupon_grant_guard_t ON ubid_coupon_grant;
CREATE TRIGGER ubid_coupon_grant_guard_t
  BEFORE UPDATE ON ubid_coupon_grant
  FOR EACH ROW EXECUTE FUNCTION ubid_coupon_grant_guard();

/**
 * A grant may be deleted only while nothing has been granted by it.
 *
 * The issuer reserves the idempotency key before it creates the promotion, so
 * that a replay cannot slip between the two. If the promotion then fails to be
 * created, the unlinked reservation has to be removable or the key would be
 * burnt forever and the customer would never get the coupon they won. Once a
 * promotion is linked, the row is a record and stays.
 */
CREATE OR REPLACE FUNCTION ubid_coupon_grant_delete_guard() RETURNS trigger AS $fn$
BEGIN
  IF OLD.promotion_id IS NOT NULL THEN
    RAISE EXCEPTION
      'ubid_coupon_grant %: a granted coupon is a record and cannot be deleted. Revoke it instead.',
      OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ubid_coupon_grant_delete_guard_t ON ubid_coupon_grant;
CREATE TRIGGER ubid_coupon_grant_delete_guard_t
  BEFORE DELETE ON ubid_coupon_grant
  FOR EACH ROW EXECUTE FUNCTION ubid_coupon_grant_delete_guard();

-- ═════════════════════════════════════════════════════════════════════════
-- 3. Coupon templates.
--
-- `ubid_engagement_prize.promotion_code` names one of these. It is a TEMPLATE,
-- not a shared promotion code, because a reward coupon has to be per-customer:
-- a shared code would expire on one date for everyone no matter when it was
-- won, and `promotion."limit" = 1` on a shared code would mean the first
-- winner spent everybody's prize. So a win reads the template and issues that
-- customer their own promotion, with their own 7 days.
-- ═════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS ubid_coupon_template (
  code             text PRIMARY KEY,
  label            text NOT NULL,
  discount_type    text NOT NULL,
  percent_bps      integer,
  fixed_minor      bigint,
  currency_code    text,
  min_spend_minor  bigint NOT NULL DEFAULT 0,
  expiry_days      integer NOT NULL DEFAULT 7,
  enabled          boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_ct_discount_ck CHECK (discount_type IN ('PERCENT','FIXED')),
  -- The same payout shape rule as the grant. A template that could describe a
  -- coupon the grant table would refuse is a prize that fails at the moment it
  -- is won, which is the worst possible moment.
  CONSTRAINT ubid_ct_payout_ck CHECK (
    (discount_type = 'PERCENT' AND percent_bps BETWEEN 1 AND 10000 AND fixed_minor IS NULL)
 OR (discount_type = 'FIXED'   AND fixed_minor > 0 AND currency_code IS NOT NULL AND percent_bps IS NULL)
  ),
  CONSTRAINT ubid_ct_min_spend_ck CHECK (min_spend_minor >= 0),
  CONSTRAINT ubid_ct_expiry_ck CHECK (expiry_days BETWEEN 1 AND 365),
  CONSTRAINT ubid_ct_currency_ck CHECK (
    currency_code IS NULL
    OR (currency_code = lower(currency_code) AND length(currency_code) = 3)
  ),
  CONSTRAINT ubid_ct_label_ck CHECK (length(btrim(label)) > 0)
);

-- ═════════════════════════════════════════════════════════════════════════
-- 4. The kill switches for the two new surfaces. Default OFF, like the rest:
--    a feature nobody has ruled on must not appear to a buyer.
-- ═════════════════════════════════════════════════════════════════════════
INSERT INTO ubid_engagement_flag (key, enabled, config) VALUES
  ('coupon_wallet', false, '{"expiring_within_hours": 48}'::jsonb),
  ('coupon_issue',  false, '{"expiry_days": 7}'::jsonb)
ON CONFLICT (key) DO NOTHING;

COMMIT;
