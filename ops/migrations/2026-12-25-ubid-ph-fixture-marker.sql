-- F-32 · Fixture attribution and a reversible suspension record.
--
-- Additive only. Nothing existing is altered, re-priced or deleted, and
-- ubid_price_history and its trigger are not touched: the recorder is an
-- append-only trigger on `price`, so a bulk pass over the 1,112 cloned peso
-- prices would permanently write fabricated UPDATED rows. PH supply is added
-- beside the European demo data instead.
--
-- Two tables, for two things a comment cannot enforce:
--
--   * ubid_fixture_object — one authoritative row per object the PH
--     provisioner creates. The marker also sits on each object's own name,
--     handle, external_id and metadata, but those are scattered across modules
--     Medusa owns; this is the single place an operator can join against to
--     answer "is this row production supply?" without trusting a prefix.
--
--   * ubid_seed_seller_suspension — the prior status of every seed seller
--     suspended under F-32, recorded BEFORE the status changes. Reversibility
--     is a stored fact, not an assumption about what the old value must have
--     been; a restore that has to guess is not a restore.

BEGIN;

CREATE TABLE IF NOT EXISTS ubid_fixture_object (
  marker       text NOT NULL,
  object_kind  text NOT NULL,
  object_id    text NOT NULL,
  batch_ref    text NOT NULL,
  note         text,
  created_at   timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (object_kind, object_id),

  -- One literal, so one grep finds every fixture row. A second marker would
  -- mean a second population nobody is looking for.
  CONSTRAINT ubid_fx_marker_ck
    CHECK (marker = 'UBID-PH-FIXTURE-F32-DO-NOT-USE'),

  CONSTRAINT ubid_fx_kind_ck CHECK (object_kind IN (
    'SELLER','MEMBER','PRODUCT','VARIANT','OFFER','PRICE','PICKUP_ADDRESS',
    'STOCK_LOCATION','VARIANT_SHIPPING','SHIPPING_OPTION','SERVICE_ZONE',
    'FULFILLMENT_SET'
  )),

  CONSTRAINT ubid_fx_nonblank_ck CHECK (
    length(btrim(object_id)) > 0 AND length(btrim(batch_ref)) > 0
  )
);

CREATE INDEX IF NOT EXISTS ubid_fx_marker_idx ON ubid_fixture_object (marker);
CREATE INDEX IF NOT EXISTS ubid_fx_batch_idx  ON ubid_fixture_object (batch_ref);
CREATE INDEX IF NOT EXISTS ubid_fx_kind_idx   ON ubid_fixture_object (object_kind);

CREATE TABLE IF NOT EXISTS ubid_seed_seller_suspension (
  seller_id        text PRIMARY KEY,
  previous_status  text NOT NULL,
  applied_status   text NOT NULL,
  reason           text NOT NULL,
  ruling_ref       text NOT NULL,
  suspended_at     timestamptz NOT NULL DEFAULT now(),
  suspended_by     text NOT NULL,
  restored_at      timestamptz,
  restored_by      text,

  -- A suspension whose prior status was already 'suspended' records nothing
  -- useful and would make a restore a no-op that looks like a success.
  CONSTRAINT ubid_sss_status_differs_ck CHECK (previous_status <> applied_status),

  CONSTRAINT ubid_sss_applied_ck CHECK (applied_status = 'suspended'),

  CONSTRAINT ubid_sss_nonblank_ck CHECK (
    length(btrim(previous_status)) > 0 AND length(btrim(reason)) > 0
    AND length(btrim(ruling_ref)) > 0 AND length(btrim(suspended_by)) > 0
  ),

  CONSTRAINT ubid_sss_restore_attributed_ck CHECK (
    (restored_at IS NULL) = (restored_by IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS ubid_sss_open_idx
  ON ubid_seed_seller_suspension (seller_id) WHERE restored_at IS NULL;

COMMIT;
