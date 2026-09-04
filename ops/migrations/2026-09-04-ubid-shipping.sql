-- uBid Philippine shipping & fulfillment (ADR-010).
--
-- Additive only. No existing table is altered: upstream Medusa owns
-- product_variant and seller, and this lane must not make them uBid-shaped.
--
-- Two conventions carried over from the money core, for the same reasons:
--   * canonical INTEGER units end to end (grams, millimetres) — a float weight
--     re-derived through two unit conversions is a quote the carrier will not
--     honour, exactly as a float peso is money nobody can reconcile;
--   * the constraint lives in DDL, so no future code path can write a state
--     the schema says is impossible.

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────
-- F-30 · Shippability. Today 307 of 307 variants have no weight or dimension.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_variant_shipping (
  variant_id        text PRIMARY KEY,
  weight_grams      integer,
  length_mm         integer,
  width_mm          integer,
  height_mm         integer,
  package_type      text NOT NULL DEFAULT 'BOX',
  -- Explicit, never inferred from NULLs by a caller that forgot to check.
  shippable_state   text NOT NULL DEFAULT 'INCOMPLETE',
  -- Where the numbers came from. An imported value and a seller-entered value
  -- are not equally trustworthy, and a DEFAULT is not trustworthy at all.
  source            text NOT NULL DEFAULT 'UNSET',
  source_ref        text,
  verified_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_vs_state_ck
    CHECK (shippable_state IN ('INCOMPLETE','SHIPPABLE','NOT_SHIPPABLE','DIGITAL')),
  CONSTRAINT ubid_vs_source_ck
    CHECK (source IN ('UNSET','SELLER','IMPORT_SHOPIFY','IMPORT_CSV','ADMIN')),
  CONSTRAINT ubid_vs_package_ck
    CHECK (package_type IN ('BOX','POLYBAG','ENVELOPE','TUBE','PALLET')),

  -- Zero and negative are not "missing" — they are wrong, and a 0 g parcel
  -- would rate at the carrier's minimum and be re-weighed at pickup.
  CONSTRAINT ubid_vs_weight_positive_ck  CHECK (weight_grams IS NULL OR weight_grams > 0),
  CONSTRAINT ubid_vs_length_positive_ck  CHECK (length_mm    IS NULL OR length_mm    > 0),
  CONSTRAINT ubid_vs_width_positive_ck   CHECK (width_mm     IS NULL OR width_mm     > 0),
  CONSTRAINT ubid_vs_height_positive_ck  CHECK (height_mm    IS NULL OR height_mm    > 0),

  -- The load-bearing one: SHIPPABLE is a promise that a carrier can be called.
  -- It cannot be claimed without all four measurements and a real source.
  CONSTRAINT ubid_vs_shippable_complete_ck CHECK (
    shippable_state <> 'SHIPPABLE' OR (
      weight_grams IS NOT NULL AND length_mm IS NOT NULL
      AND width_mm IS NOT NULL AND height_mm IS NOT NULL
      AND source <> 'UNSET'
    )
  )
);

CREATE INDEX IF NOT EXISTS ubid_vs_state_idx  ON ubid_variant_shipping (shippable_state);
CREATE INDEX IF NOT EXISTS ubid_vs_source_idx ON ubid_variant_shipping (source);

-- ─────────────────────────────────────────────────────────────────────────
-- F-31 · Seller shipping origin. The seller table has no address columns at
-- all, and the only addresses in the system are five European warehouses.
-- Kept out of `seller` deliberately: business identity is not a pickup point,
-- and a seller will eventually ship from more than one.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_seller_pickup_address (
  id                 text PRIMARY KEY,
  seller_id          text NOT NULL,
  label              text,
  contact_name       text NOT NULL,
  contact_phone      text NOT NULL,
  country_code       text NOT NULL DEFAULT 'ph',
  -- The Philippine hierarchy is four levels. Indonesia's is three, and a
  -- carrier adapter written against the wrong one loses the barangay, which
  -- is the level PH couriers actually route the last mile on.
  region             text NOT NULL,
  province           text NOT NULL,
  city_municipality  text NOT NULL,
  barangay           text NOT NULL,
  street_address     text NOT NULL,
  postal_code        text NOT NULL,
  landmark           text,
  -- Per-carrier location codes (J&T area code, etc). Codes, never secrets.
  carrier_codes      jsonb NOT NULL DEFAULT '{}'::jsonb,
  serviceability     text NOT NULL DEFAULT 'UNKNOWN',
  serviceability_reason text,
  is_default         boolean NOT NULL DEFAULT false,
  verified_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,

  CONSTRAINT ubid_spa_serviceability_ck
    CHECK (serviceability IN ('UNKNOWN','SERVICEABLE','NOT_SERVICEABLE','RESTRICTED')),
  -- A PH address without a barangay is not addressable. Blank-but-present is
  -- the shape a NOT NULL alone would happily accept.
  CONSTRAINT ubid_spa_ph_barangay_ck CHECK (
    country_code <> 'ph' OR length(btrim(barangay)) > 0
  ),
  CONSTRAINT ubid_spa_nonblank_ck CHECK (
    length(btrim(contact_name)) > 0 AND length(btrim(contact_phone)) > 0
    AND length(btrim(region)) > 0 AND length(btrim(province)) > 0
    AND length(btrim(city_municipality)) > 0
    AND length(btrim(street_address)) > 0 AND length(btrim(postal_code)) > 0
  ),
  -- SERVICEABLE is a claim a carrier made. It cannot be self-asserted.
  CONSTRAINT ubid_spa_serviceable_verified_ck CHECK (
    serviceability <> 'SERVICEABLE' OR verified_at IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS ubid_spa_seller_idx ON ubid_seller_pickup_address (seller_id)
  WHERE deleted_at IS NULL;
-- At most one default origin per seller, enforced by the database rather than
-- by whichever code path happens to set the flag.
CREATE UNIQUE INDEX IF NOT EXISTS ubid_spa_one_default_idx
  ON ubid_seller_pickup_address (seller_id)
  WHERE is_default AND deleted_at IS NULL;

-- ─────────────────────────────────────────────────────────────────────────
-- Shipments. One order already belongs to exactly one seller (111/111, zero
-- spanning), so a shipment inherits that attribution rather than re-deriving it.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_shipment (
  id                    text PRIMARY KEY,
  order_id              text NOT NULL,
  seller_id             text NOT NULL,
  carrier               text NOT NULL,
  service_code          text NOT NULL,
  awb                   text,
  label_ref             text,
  state                 text NOT NULL DEFAULT 'DRAFT',
  -- What the buyer was quoted, and what the carrier actually charged. Two
  -- columns because they will differ: the courier re-weighs at pickup. The
  -- quote is never rewritten to match — that difference is an economic event.
  quoted_amount_minor   bigint,
  charged_amount_minor  bigint,
  currency_code         text NOT NULL DEFAULT 'php',
  quote_is_fallback     boolean NOT NULL DEFAULT false,
  declared_weight_grams integer,
  charged_weight_grams  integer,
  pickup_address_id     text,
  booking_key           text,
  failure_reason        text,
  -- The occurred_at of the last APPLIED carrier event. Ordering same-stage
  -- events against updated_at would compare the carrier's clock to ours,
  -- and a real event that happened hours ago would read as stale.
  last_event_at         timestamptz,
  booked_at             timestamptz,
  picked_up_at          timestamptz,
  delivered_at          timestamptz,
  cancelled_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_shp_state_ck CHECK (state IN (
    'DRAFT','BOOKING','BOOKED','PICKED_UP','IN_TRANSIT','OUT_FOR_DELIVERY',
    'DELIVERED','FAILED_DELIVERY','RETURNING','RETURNED','CANCELLED','LOST','UNKNOWN'
  )),
  -- A shipment past booking without a waybill is an orphan by definition.
  CONSTRAINT ubid_shp_awb_required_ck CHECK (
    state IN ('DRAFT','BOOKING','CANCELLED') OR awb IS NOT NULL
  ),
  CONSTRAINT ubid_shp_delivered_ts_ck CHECK (
    state <> 'DELIVERED' OR delivered_at IS NOT NULL
  ),
  -- Never quote nothing. A rating failure must refuse, not price at zero.
  CONSTRAINT ubid_shp_quote_positive_ck CHECK (
    quoted_amount_minor IS NULL OR quoted_amount_minor > 0
  ),
  CONSTRAINT ubid_shp_weight_positive_ck CHECK (
    (declared_weight_grams IS NULL OR declared_weight_grams > 0)
    AND (charged_weight_grams IS NULL OR charged_weight_grams > 0)
  )
);

-- One waybill exists once. A duplicate booking must collide, not create a twin.
CREATE UNIQUE INDEX IF NOT EXISTS ubid_shp_awb_uk
  ON ubid_shipment (carrier, awb) WHERE awb IS NOT NULL;
-- Booking idempotency, in DDL for the same reason payment idempotency is.
CREATE UNIQUE INDEX IF NOT EXISTS ubid_shp_booking_key_uk
  ON ubid_shipment (booking_key) WHERE booking_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ubid_shp_order_idx  ON ubid_shipment (order_id);
CREATE INDEX IF NOT EXISTS ubid_shp_seller_idx ON ubid_shipment (seller_id);
CREATE INDEX IF NOT EXISTS ubid_shp_state_idx  ON ubid_shipment (state);

-- ─────────────────────────────────────────────────────────────────────────
-- Carrier event inbox. Same discipline as ubid_payment_event, for the same
-- reason: verify → persist → acknowledge → process asynchronously.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_shipment_event (
  id                text PRIMARY KEY,
  carrier           text NOT NULL,
  carrier_event_id  text NOT NULL,
  awb               text,
  event_type        text NOT NULL,
  -- The carrier's own string, kept verbatim. uBid state is never this value.
  raw_status        text,
  mapped_state      text,
  occurred_at       timestamptz,
  payload           jsonb NOT NULL,
  signature_verified boolean NOT NULL DEFAULT false,
  status            text NOT NULL DEFAULT 'PENDING',
  attempts          integer NOT NULL DEFAULT 0,
  last_error        text,
  processed_at      timestamptz,
  received_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_se_status_ck
    CHECK (status IN ('PENDING','PROCESSED','FAILED','REFUSED','IGNORED')),
  -- An unverified event can never be processed into shipment state.
  CONSTRAINT ubid_se_verified_before_processed_ck CHECK (
    status <> 'PROCESSED' OR signature_verified
  ),
  -- Processed means processed. A failure marked done is never retried, and the
  -- tracking update is lost silently — the payments lane found this one by
  -- mutation and it is the same shape here.
  CONSTRAINT ubid_se_processed_ts_ck CHECK (
    (status = 'PROCESSED') = (processed_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ubid_se_carrier_event_uk
  ON ubid_shipment_event (carrier, carrier_event_id);
CREATE INDEX IF NOT EXISTS ubid_se_status_idx ON ubid_shipment_event (status)
  WHERE status <> 'PROCESSED';
CREATE INDEX IF NOT EXISTS ubid_se_awb_idx ON ubid_shipment_event (carrier, awb);

-- ─────────────────────────────────────────────────────────────────────────
-- Carrier connection state. Credential STATE, never credentials.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_carrier_account (
  carrier         text PRIMARY KEY,
  environment     text NOT NULL DEFAULT 'sandbox',
  connection_state text NOT NULL DEFAULT 'NOT_CONNECTED',
  capabilities    jsonb NOT NULL DEFAULT '{}'::jsonb,
  restriction_reason text,
  last_sync_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_ca_env_ck CHECK (environment IN ('sandbox','production')),
  CONSTRAINT ubid_ca_state_ck
    CHECK (connection_state IN ('NOT_CONNECTED','CONNECTED','RESTRICTED','FAILED'))
);

COMMIT;
