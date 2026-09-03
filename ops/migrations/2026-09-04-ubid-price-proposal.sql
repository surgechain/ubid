-- PriceProposal V1 (ADR-005). Buyer-to-SellerOffer negotiation.
--
-- `Offer` in Mercur is the SELLER'S LISTING and is not touched here. A proposal
-- targets one SellerOffer, never a CanonicalProduct: the buyer is negotiating
-- with one seller over that seller's price and stock.
--
-- Proposals are IMMUTABLE. A counter never edits an amount; it inserts the next
-- version in the same thread. Acceptance therefore targets one exact row, which
-- is what removes the accept-vs-counter race.

CREATE TABLE IF NOT EXISTS ubid_price_proposal (
  id                        text PRIMARY KEY,
  thread_id                 text NOT NULL,
  version                   int  NOT NULL DEFAULT 1,
  parent_id                 text REFERENCES ubid_price_proposal(id),
  offer_id                  text NOT NULL,
  seller_id                 text NOT NULL,
  customer_id               text NOT NULL,
  variant_id                text NOT NULL,
  proposed_by               text NOT NULL CHECK (proposed_by IN ('buyer','seller')),
  amount                    numeric NOT NULL CHECK (amount > 0),
  currency_code             text NOT NULL,
  quantity                  int NOT NULL DEFAULT 1 CHECK (quantity > 0),
  status                    text NOT NULL DEFAULT 'OPEN'
                              CHECK (status IN ('OPEN','ACCEPTED','DECLINED','COUNTERED',
                                                'WITHDRAWN','EXPIRED','PURCHASED','SOLD_OUT')),
  expires_at                timestamptz NOT NULL,
  entitlement_price_list_id text,
  entitlement_expires_at    timestamptz,
  order_id                  text,
  decline_reason            text,
  idempotency_key           text,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now()
);

-- Exactly one live version per negotiation. A superseded version can never be
-- accepted, and two live versions can never disagree about the price.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ubid_pprop_live_version
  ON ubid_price_proposal(thread_id) WHERE status = 'OPEN';

-- Duplicate submits (double click, retried request) resolve to the same row
-- instead of opening a second negotiation.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ubid_pprop_idempotency
  ON ubid_price_proposal(customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ubid_pprop_offer    ON ubid_price_proposal(offer_id, status);
CREATE INDEX IF NOT EXISTS idx_ubid_pprop_customer ON ubid_price_proposal(customer_id, status);
CREATE INDEX IF NOT EXISTS idx_ubid_pprop_seller   ON ubid_price_proposal(seller_id, status);
CREATE INDEX IF NOT EXISTS idx_ubid_pprop_thread   ON ubid_price_proposal(thread_id, version);
-- the checkout lookup: this buyer's live entitlement for this listing
CREATE INDEX IF NOT EXISTS idx_ubid_pprop_entitlement
  ON ubid_price_proposal(customer_id, offer_id) WHERE status = 'ACCEPTED';

-- Seller policy. Resolved offer -> seller -> platform default.
CREATE TABLE IF NOT EXISTS ubid_price_proposal_policy (
  id                      text PRIMARY KEY,
  seller_id               text NOT NULL,
  offer_id                text,                       -- null = the seller's default
  enabled                 boolean NOT NULL DEFAULT true,
  min_amount              numeric,                    -- PRIVATE. Never returned to a buyer.
  min_percent_of_price    numeric,                    -- PRIVATE.
  auto_reject_below       boolean NOT NULL DEFAULT true,
  proposal_ttl_hours      int NOT NULL DEFAULT 48,
  entitlement_ttl_hours   int NOT NULL DEFAULT 24,
  max_open_per_buyer      int NOT NULL DEFAULT 3,
  cooldown_minutes        int NOT NULL DEFAULT 2,
  -- Present so the shape is stable. INERT in V1: no code path reads it to accept
  -- anything automatically. Enabling it needs an explicit owner ruling.
  auto_accept_at_or_above numeric,
  blocked_customer_ids    jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ubid_pprop_policy_seller
  ON ubid_price_proposal_policy(seller_id) WHERE offer_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ubid_pprop_policy_offer
  ON ubid_price_proposal_policy(seller_id, offer_id) WHERE offer_id IS NOT NULL;

-- Append-only. The evidence trail for what price was agreed, by whom, when.
CREATE TABLE IF NOT EXISTS ubid_price_proposal_event (
  id            text PRIMARY KEY,
  proposal_id   text NOT NULL,
  thread_id     text NOT NULL,
  actor_type    text NOT NULL CHECK (actor_type IN ('buyer','seller','system','admin')),
  actor_id      text,
  type          text NOT NULL,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ubid_pprop_event_thread ON ubid_price_proposal_event(thread_id, at);
