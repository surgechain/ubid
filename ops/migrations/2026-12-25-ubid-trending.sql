-- uBid Phase 3 · trending and best-deals shelves.
--
-- There is no new TABLE here, and that is the point.
--
-- A "trending" shelf is the classic place a fabricated number gets stored: a
-- popularity column, a seeded rank, a pinned slot, a "boost" a merchandiser can
-- type in. None of those exist. Both shelves are computed at read time from
-- rows that were already written for other reasons — `ubid_engagement_event`
-- (PRODUCT_VIEW, ADD_TO_CART), real orders, and `ubid_price_history` — so the
-- only way to appear on a shelf is for the activity to have really happened.
--
-- Two things are added:
--   * one feature flag per shelf, default OFF, carrying the published ranking
--     weights so the score a caller is shown can be recomputed from the counts
--     beside it;
--   * one index, so the 24h window read does not scan the event table.
--
-- Depends on 2026-12-25-ubid-engagement.sql (the flag and event tables). The
-- dependency is asserted below rather than assumed: a silent no-op would leave
-- a shelf permanently and inexplicably off.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.ubid_engagement_flag') IS NULL
     OR to_regclass('public.ubid_engagement_event') IS NULL THEN
    RAISE EXCEPTION
      'ubid-trending requires 2026-12-25-ubid-engagement.sql (ubid_engagement_flag and ubid_engagement_event) to be applied first';
  END IF;
END $$;

-- ─────────────────────────────────────────────────────────────────────────
-- Flags. Default OFF: a shelf nobody has ruled on must not appear to a buyer.
--
-- The weights are integers and are returned with every shelf. Integers, because
-- a float weight makes the published score unreproducible from the published
-- counts — and a score nobody can recompute is an assertion, not a ranking.
--
--   weight_view          a PRODUCT_VIEW row
--   weight_add_to_cart   an ADD_TO_CART row — stronger intent than a view
--   weight_unit_sold     a unit on a real order — the strongest signal there is
--
-- `limit` is a CEILING, never a target. Nothing tops a shelf up to it: if only
-- three offers saw real activity, the shelf has three items. `candidate_cap`
-- bounds how many offers one ranking pass will consider.
--
-- There is deliberately NO "minimum items", "backfill" or "boost" key. A shelf
-- with too little real activity returns fewer items or none, and that emptiness
-- is the honest state of a quiet catalogue.
-- ─────────────────────────────────────────────────────────────────────────
INSERT INTO ubid_engagement_flag (key, enabled, config) VALUES
  ('trending_shelf', false,
   '{"limit": 12, "candidate_cap": 500,
     "weight_view": 1, "weight_add_to_cart": 5, "weight_unit_sold": 20}'::jsonb),
  -- best_deals ranks by a substantiated discount, so it also needs the C-12
  -- reference window. 30 days is the Omnibus period `referencePriceFor` uses;
  -- it is restated here only so an operator can shorten it, never lengthen a
  -- claim beyond what history can back.
  ('best_deals_shelf', false,
   '{"limit": 12, "candidate_cap": 500, "reference_window_days": 30,
     "currency_code": "php",
     "weight_view": 1, "weight_add_to_cart": 5, "weight_unit_sold": 20}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- ─────────────────────────────────────────────────────────────────────────
-- The window read.
--
-- `ubid_ee_type_time_idx (type, occurred_at DESC)` already serves "events of
-- this type since X". The shelf then GROUPs that slice by ref, so the ref
-- columns are carried on the index to keep the 24h aggregate off the heap.
-- Partial on `ref_id IS NOT NULL`, because an event naming nothing can never be
-- attributed to an offer and so is never part of this read.
-- ─────────────────────────────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS ubid_ee_shelf_window_idx
  ON ubid_engagement_event (type, occurred_at DESC, ref_type, ref_id)
  WHERE ref_id IS NOT NULL;

COMMIT;
