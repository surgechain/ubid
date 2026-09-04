-- Automated Bargaining V1 (ADR-006 rev 2).
--
-- Three layers stay separate: the MANDATE is the seller's delegated authority,
-- the ENGINE decides inside it, and PriceProposal (ADR-005) executes. Nothing
-- here changes how a proposal or an entitlement works.

-- The mandate is IMMUTABLE and VERSIONED. Editing creates a new version; a
-- negotiation stays pinned to the version it began under, so a seller changing
-- their mind never rewrites a negotiation already in flight.
CREATE TABLE IF NOT EXISTS ubid_bargaining_mandate (
  id                       text PRIMARY KEY,
  seller_id                text NOT NULL,
  offer_id                 text,                    -- null = the seller's default
  version                  int  NOT NULL DEFAULT 1,
  supersedes_id            text REFERENCES ubid_bargaining_mandate(id),

  policy_kind              text NOT NULL DEFAULT 'GROSS_PRICE'
                             CHECK (policy_kind IN ('GROSS_PRICE','NET_MARGIN')),
  -- NET_MARGIN is declared so it can be added without replacing the engine.
  -- It is NOT implemented: there is no cost data and commission is currently 0%.

  -- A THRESHOLD IS NOT DELEGATION. Automated selling happens only when the
  -- seller explicitly grants it, which is what `authority_mode` records.
  authority_mode           text NOT NULL DEFAULT 'none'
                             CHECK (authority_mode IN ('none','counter_only','accept_and_counter')),
  granted_at               timestamptz,
  granted_by               text,

  floor_amount             numeric,                 -- PRIVATE. Never leaves the server.
  floor_percent            numeric,                 -- PRIVATE. Percentage of the EFFECTIVE price.
  accept_at_or_above       numeric,                 -- PRIVATE.
  accept_percent           numeric,                 -- PRIVATE.

  max_rounds               int NOT NULL DEFAULT 3  CHECK (max_rounds BETWEEN 1 AND 5),
  -- Configurable per seller, but bounded by the platform: a counter that stands
  -- for hours leaves the seller exposed to a mandate they have since changed.
  counter_ttl_minutes      int NOT NULL DEFAULT 30 CHECK (counter_ttl_minutes BETWEEN 5 AND 240),
  entitlement_ttl_hours    int NOT NULL DEFAULT 24 CHECK (entitlement_ttl_hours BETWEEN 1 AND 168),

  min_stock_to_bargain     int NOT NULL DEFAULT 1,
  max_live_entitlements    int NOT NULL DEFAULT 5,
  bargain_during_promotion boolean NOT NULL DEFAULT true,
  counter_low_offers       boolean NOT NULL DEFAULT true,

  max_open_per_buyer       int NOT NULL DEFAULT 1,
  cooldown_minutes         int NOT NULL DEFAULT 60,
  max_per_buyer_per_day    int NOT NULL DEFAULT 10,

  status                   text NOT NULL DEFAULT 'active'
                             CHECK (status IN ('active','paused','superseded')),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),

  -- a mandate that cannot be satisfied is refused at creation, not at decision time
  CONSTRAINT floor_below_accept CHECK (
    floor_amount IS NULL OR accept_at_or_above IS NULL OR floor_amount <= accept_at_or_above)
);

-- Exactly one live mandate per scope.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ubid_mandate_seller_default
  ON ubid_bargaining_mandate(seller_id)
  WHERE offer_id IS NULL AND status <> 'superseded';
CREATE UNIQUE INDEX IF NOT EXISTS uq_ubid_mandate_offer
  ON ubid_bargaining_mandate(seller_id, offer_id)
  WHERE offer_id IS NOT NULL AND status <> 'superseded';
CREATE INDEX IF NOT EXISTS idx_ubid_mandate_lookup ON ubid_bargaining_mandate(offer_id, status);

-- Append-only. Every automated act cites the mandate version and the rule that
-- authorised it, and replays from its own inputs to the same decision.
CREATE TABLE IF NOT EXISTS ubid_bargain_decision (
  id            text PRIMARY KEY,
  customer_id   text NOT NULL,
  offer_id      text NOT NULL,
  thread_id     text,
  proposal_id   text,
  mandate_id    text,
  decision      text NOT NULL
                  CHECK (decision IN ('ALREADY_BETTER','ACCEPT','COUNTER','DECLINE','ESCALATE','BLOCKED')),
  rule          text NOT NULL,
  inputs        jsonb NOT NULL DEFAULT '{}'::jsonb,
  output_amount numeric,
  at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ubid_decision_offer ON ubid_bargain_decision(offer_id, at);
CREATE INDEX IF NOT EXISTS idx_ubid_decision_buyer ON ubid_bargain_decision(customer_id, at);

-- A seller must be able to tell the prices THEY set from the prices uBid set
-- under their authority.
ALTER TABLE ubid_price_proposal
  ADD COLUMN IF NOT EXISTS authored_by text NOT NULL DEFAULT 'buyer'
    CHECK (authored_by IN ('buyer','seller','ubid_agent'));
ALTER TABLE ubid_price_proposal
  ADD COLUMN IF NOT EXISTS mandate_id text;
