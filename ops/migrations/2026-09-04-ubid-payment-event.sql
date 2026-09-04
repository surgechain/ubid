-- uBid provider payment event inbox (ADR-009 §4.2).
--
-- The webhook handler's only job is to make an event durable and say 200. This
-- table is what makes that honest: the event is persisted BEFORE it is
-- acknowledged, so "we told the provider we have it" and "we have it" are the
-- same fact rather than a hope.
--
-- The shape is forced by a documented provider behaviour rather than taste.
-- Xendit marks an event failed if there is no response within 30 seconds and
-- does NOT retry anything it marked Timeout. So a ledger write behind a slow
-- query would not delay a payment -- it would permanently destroy one. Posting
-- therefore happens after the acknowledgement, from this table, retryably.
--
-- Unlike ubid_ledger_entry this table is NOT append-only: an event legitimately
-- moves PENDING -> POSTED as it is worked. The immutable record is the ledger;
-- this is the queue in front of it.

CREATE TABLE IF NOT EXISTS ubid_payment_event (
  id                  text PRIMARY KEY,

  provider            text NOT NULL,
  -- The provider's own id for this event. The duplicate-delivery defence, and
  -- the reason it is a constraint rather than a lookup-then-insert: a check in
  -- application code races against a concurrent redelivery, a UNIQUE index
  -- cannot.
  provider_event_id   text NOT NULL,
  event_type          text NOT NULL,

  -- The raw payload exactly as received, so a posting bug can be re-run against
  -- what actually arrived rather than against what we thought had arrived.
  payload             jsonb NOT NULL,

  -- Recorded, not assumed. A row that reached this table without a verified
  -- signature must be visible as such rather than indistinguishable from a
  -- genuine one.
  signature_verified  boolean NOT NULL,

  status              text NOT NULL DEFAULT 'PENDING' CHECK (status IN (
                        'PENDING',   -- durable, not yet posted
                        'POSTED',    -- ledger entries written
                        'REFUSED',   -- posting refused by a ledger rule; needs a human
                        'IGNORED'    -- not an event that moves money
                      )),

  attempts            int NOT NULL DEFAULT 0,
  last_error          text,
  received_at         timestamptz NOT NULL DEFAULT now(),
  posted_at           timestamptz,

  CONSTRAINT ubid_payment_event_unique UNIQUE (provider, provider_event_id),
  -- A posted event must say when. A POSTED row with no timestamp means the
  -- worker lied about its own progress.
  CONSTRAINT ubid_payment_event_posted_stamped CHECK (
    status <> 'POSTED' OR posted_at IS NOT NULL
  ),
  -- An event may only be posted if its signature was verified. This is the
  -- rule that makes an unverified payload inert rather than merely flagged.
  CONSTRAINT ubid_payment_event_posted_verified CHECK (
    status <> 'POSTED' OR signature_verified
  )
);

CREATE INDEX IF NOT EXISTS idx_ubid_payment_event_pending
  ON ubid_payment_event (received_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_ubid_payment_event_status
  ON ubid_payment_event (provider, status);
