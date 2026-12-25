-- D-1 · Wanted — buyer demand posts.
--
-- Inverts the marketplace: the buyer states a need, sellers come to them. The
-- storefront has advertised /wanted as a ComingSoon page with no backend behind
-- it; these are the first two tables that make the promise real.
--
-- Additive only. No existing table is altered and nothing here references
-- `customer`, `seller` or `product_category` by foreign key — upstream Medusa
-- and Mercur own those, and this lane must not make them uBid-shaped. Owner ids
-- are therefore plain text and the queries in apps/api/src/lib/ubid-wanted/
-- carry the scoping instead.
--
-- Three conventions carried over from the money core and the shipping lane, for
-- the same reasons:
--
--   * money is INTEGER minor units end to end. A budget stored as a float peso
--     is a figure nobody can reconcile against an order;
--   * an ABSENT budget is NULL, never 0. Zero is not "no budget" — it is a
--     buyer declaring they will pay nothing, and a seller browsing the board
--     cannot tell the two apart once they have been collapsed;
--   * the constraint lives in DDL, so no future code path can write a state the
--     schema says is impossible.
--
-- ─────────────────────────────────────────────────────────────────────────
-- 🔒 THE COMPETITOR-VISIBILITY RULING THIS SCHEMA ASSUMES
--
-- The roadmap lists "whether responses are private or public" as an OPEN owner
-- ruling for D-1. Until that ruling exists this schema and its library default
-- to the conservative half: a response is PRIVATE between the responding seller
-- and the posting buyer.
--
--   * the buyer sees every response to their own post;
--   * a seller sees their OWN response and nothing else — not another seller's
--     message, not their price, and not a count of how many others replied.
--
-- A response count is itself auction information: it tells a seller how hard
-- they must undercut, and a visible price tells them exactly what to undercut
-- by. Wanted would become a reverse auction nobody ruled on. The asymmetry also
-- decides which default is safe: opening a private board later is a new read
-- query, while closing a public one cannot un-leak the prices already shown.
--
-- There is no column here that aggregates responses, deliberately. An
-- `response_count` on the post would be read straight onto a seller's screen by
-- the first UI that found it convenient.
-- ─────────────────────────────────────────────────────────────────────────

BEGIN;

-- ─────────────────────────────────────────────────────────────────────────
-- The demand post itself.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_wanted_post (
  id                   text PRIMARY KEY,
  -- The buyer. Every read, edit and close in the library scopes on this column
  -- in the WHERE clause rather than in a handler, so a caller that forgets
  -- cannot widen it.
  customer_id          text NOT NULL,

  title                text NOT NULL,
  description          text,

  -- Optional taxonomy. `department_id` is the ROOT of uBid's category tree
  -- (ADR-003) and is DERIVED from category_id when one is given, never taken
  -- from the client alongside it — two independently-settable fields would let
  -- a post claim a category that is not in the department it also claims.
  category_id          text,
  department_id        text,

  -- Optional budget. NULL means "the buyer did not say", which is a different
  -- and more common answer than any number.
  budget_amount_minor  bigint,
  budget_currency_code text,

  quantity             integer NOT NULL DEFAULT 1,

  -- OPEN is the only state sellers can respond to. FULFILLED is kept distinct
  -- from CLOSED because it is the success metric D-1 is measured on — the share
  -- of posts that ended in a transaction — and collapsing the two would destroy
  -- the only signal the board produces.
  --
  -- ⛔ There is deliberately no moderation state. Abuse control is an open owner
  -- ruling and nothing in this build can write a REMOVED row, so declaring one
  -- would create a state the product cannot reach or explain.
  status               text NOT NULL DEFAULT 'OPEN',
  closed_at            timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_wp_status_ck CHECK (status IN ('OPEN','CLOSED','FULFILLED')),

  -- A post with no owner is the shape the seller-isolation defect wrote in the
  -- shipping lane: a row nobody owns is a row everybody can claim.
  CONSTRAINT ubid_wp_owner_ck CHECK (length(btrim(customer_id)) > 0),
  -- Blank-but-present is exactly what NOT NULL alone accepts, and a blank
  -- title is an empty card on a public board.
  CONSTRAINT ubid_wp_title_ck CHECK (length(btrim(title)) > 0),

  -- The load-bearing money constraint. An amount without a currency is not a
  -- price, and a currency without an amount is a budget the UI will render as
  -- "₱" followed by nothing. They are present together or absent together.
  CONSTRAINT ubid_wp_budget_pair_ck CHECK (
    (budget_amount_minor IS NULL) = (budget_currency_code IS NULL)
  ),
  -- Zero and negative are not "unspecified" — they are wrong. This is the DDL
  -- half of "absent must not become 0": the library passes NULL, and the
  -- database refuses the collapsed value even if some future caller does not.
  CONSTRAINT ubid_wp_budget_positive_ck CHECK (
    budget_amount_minor IS NULL OR budget_amount_minor > 0
  ),
  -- Lowercase everywhere, as in ubid_shipment and `price`. 'PHP' and 'php'
  -- comparing unequal is how a budget silently stops matching an offer.
  CONSTRAINT ubid_wp_currency_lower_ck CHECK (
    budget_currency_code IS NULL
    OR (budget_currency_code = lower(budget_currency_code)
        AND length(budget_currency_code) = 3)
  ),

  -- Wanting zero of something is not a demand signal.
  CONSTRAINT ubid_wp_quantity_ck CHECK (quantity > 0),

  -- An OPEN post with a close date, or a closed post without one, is a row two
  -- readers would disagree about. The shipping lane's event inbox paid for this
  -- exact shape — a status and its timestamp allowed to drift apart.
  CONSTRAINT ubid_wp_closed_ts_ck CHECK ((status = 'OPEN') = (closed_at IS NULL))
);

-- The buyer's own board — the only list a store route ever renders.
CREATE INDEX IF NOT EXISTS ubid_wp_customer_idx
  ON ubid_wanted_post (customer_id, created_at DESC);
-- The seller's browse. Partial, because a seller never pages through closed
-- posts: the whole query is "what is still open".
CREATE INDEX IF NOT EXISTS ubid_wp_open_idx
  ON ubid_wanted_post (created_at DESC) WHERE status = 'OPEN';
CREATE INDEX IF NOT EXISTS ubid_wp_department_idx
  ON ubid_wanted_post (department_id) WHERE department_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ubid_wp_category_idx
  ON ubid_wanted_post (category_id) WHERE category_id IS NOT NULL;

-- ─────────────────────────────────────────────────────────────────────────
-- A seller's response to a post.
--
-- The one FK in this migration, and it points at the other uBid table: a
-- response to a post that does not exist is not a response. ON DELETE CASCADE
-- because a deleted post must not leave sellers' replies addressed to nothing.
-- ─────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ubid_wanted_response (
  id                    text PRIMARY KEY,
  post_id               text NOT NULL REFERENCES ubid_wanted_post(id) ON DELETE CASCADE,
  -- The responding seller. Every response read and write scopes on this column,
  -- which is what keeps one seller out of another's reply.
  seller_id             text NOT NULL,

  message               text,
  -- Optional pointers into the catalogue the seller already has. Text, not FKs,
  -- for the reason in the header: `offer` and `product_variant` are Mercur's.
  offer_id              text,
  variant_id            text,

  -- What the seller will do it for. Optional, for the same reason the budget is:
  -- "I have this, let us talk" is a legitimate response, and a 0 would read on
  -- the buyer's screen as a free item.
  offered_amount_minor  bigint,
  offered_currency_code text,
  available_quantity    integer,

  -- WITHDRAWN is the seller's own retraction. ACCEPTED/DECLINED are the buyer's
  -- answer, so the lifecycle has exactly one writer per transition.
  status                text NOT NULL DEFAULT 'ACTIVE',
  withdrawn_at          timestamptz,
  answered_at           timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubid_wr_status_ck
    CHECK (status IN ('ACTIVE','WITHDRAWN','ACCEPTED','DECLINED')),

  CONSTRAINT ubid_wr_owner_ck CHECK (length(btrim(seller_id)) > 0),

  -- A response carrying neither words nor a price is noise on the buyer's
  -- board. One of the two is the minimum for it to be worth delivering.
  CONSTRAINT ubid_wr_substance_ck CHECK (
    (message IS NOT NULL AND length(btrim(message)) > 0)
    OR offered_amount_minor IS NOT NULL
  ),

  -- The same three money rules as the post, for the same three reasons.
  CONSTRAINT ubid_wr_price_pair_ck CHECK (
    (offered_amount_minor IS NULL) = (offered_currency_code IS NULL)
  ),
  CONSTRAINT ubid_wr_price_positive_ck CHECK (
    offered_amount_minor IS NULL OR offered_amount_minor > 0
  ),
  CONSTRAINT ubid_wr_currency_lower_ck CHECK (
    offered_currency_code IS NULL
    OR (offered_currency_code = lower(offered_currency_code)
        AND length(offered_currency_code) = 3)
  ),
  CONSTRAINT ubid_wr_quantity_ck CHECK (
    available_quantity IS NULL OR available_quantity > 0
  ),

  CONSTRAINT ubid_wr_withdrawn_ts_ck CHECK (
    (status = 'WITHDRAWN') = (withdrawn_at IS NOT NULL)
  ),
  CONSTRAINT ubid_wr_answered_ts_ck CHECK (
    (status IN ('ACCEPTED','DECLINED')) = (answered_at IS NOT NULL)
  )
);

-- One live response per seller per post. Without this a seller can post the
-- same reply fifty times, which is the cheapest abuse vector on the board and
-- the one moderation has not been built to clean up. It also gives "edit your
-- own response" a single unambiguous target.
CREATE UNIQUE INDEX IF NOT EXISTS ubid_wr_one_active_uk
  ON ubid_wanted_response (post_id, seller_id) WHERE status = 'ACTIVE';
-- The buyer's read: every response to one post.
CREATE INDEX IF NOT EXISTS ubid_wr_post_idx
  ON ubid_wanted_response (post_id, created_at DESC);
-- The seller's read: only ever their own rows. Leading with seller_id so the
-- scoped query cannot accidentally be served by a post-only scan.
CREATE INDEX IF NOT EXISTS ubid_wr_seller_idx
  ON ubid_wanted_response (seller_id, created_at DESC);

COMMIT;
