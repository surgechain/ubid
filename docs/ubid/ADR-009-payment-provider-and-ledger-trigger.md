# ADR-009 · Philippine payment provider, and the event that posts to the ledger

**Status: DESIGN + PROVIDER RESEARCH ONLY. No credentials, no integration, no money moved.**
**Phase 1B. The financial core is frozen at `f83e9e7d` and this ADR does not reopen it.**

Read against ADR-008. That document built the accounting truth; this one decides
which regulated party moves the money and, more importantly, **exactly which
event is allowed to write to the book**.

---

## 1 · What was verified, and what was not

Everything below marked ✅ was read from the providers' current official
documentation during this pass. Items marked ⚠️ could not be confirmed from
public docs and **must be settled with the provider before integration** — they
are not assumptions to build on.

## 2 · Provider comparison

### 2.1 Xendit — xenPlatform

✅ **Two sub-account models, and the distinction is the whole decision.**

| | who holds the money | who withdraws |
|---|---|---|
| **Owned** sub-account | the platform controls funds on the merchant's behalf | platform pays out |
| **Managed** sub-account | the merchant, with their own dashboard and balance | merchant withdraws |

Each sub-account has "a separate balance and transaction history". This maps
directly onto the owner ruling that a regulated provider should hold merchant
funds rather than uBid pooling seller cash — **managed sub-accounts are that
architecture, expressed in the provider's own model.**

✅ **Accept on behalf of a seller** — the `for-user-id` request header routes a
charge to a sub-account, and "the payment would go straight to the sub account
balance instead of master account's balance."

✅ **Split and platform fee** — `POST /split_rules` defines a reusable rule, flat
or percent, **PHP supported**; a charge references it with the
`with-split-rule` header. If a destination is null it defaults to the platform
account.

🚨 **Documented constraint**: "The amount split must leave some remainder for
transaction fees, otherwise the split will fail upon settlement." A 100% split
to a seller fails *at settlement*, not at charge time — meaning it fails late,
after the buyer has paid. Commission must be modelled so the platform's cut
covers provider fees, or splits must be under-allocated deliberately.

✅ **Webhooks** — `x-callback-token` header, one secret per account, present on
the master account and on **managed** sub-accounts. Retries up to **six times
with exponential backoff over 24 hours**.

🚨🚨 **The reliability trap that shapes §4**: Xendit marks an event failed with
no response **within 30 seconds**, and **"auto-retry will not retry any event
with Timeout status."** A slow endpoint does not get a second chance. A ledger
write behind a slow query is therefore not a delayed posting — it is a
**permanently lost payment event**. This single fact dictates that the webhook
handler must acknowledge fast and post separately.

✅ Payouts/disbursements to PH banks and e-wallets via the Payouts API; balance
transfers between accounts; merchant self-service withdrawal for managed
accounts.

### 2.2 PayMongo — Platforms / Fintech Infrastructure

The earlier ADR-008 claim that PayMongo "is not a marketplace product" was
wrong, and the correction stands: PayMongo does have a platform stack. But the
current documentation is more qualified than the marketing, and the difference
matters for Phase 1B.

✅ **Linked Accounts** — a directional parent→child relationship where the parent
"can onboard and operate on behalf of the other, the child", including
"transact on the child's behalf". Relationships are **one-directional and not
transitive**: a platform cannot reach its merchants' own sub-merchants without a
separate direct link.

✅ **Live today**: Onboarding-as-a-Service (KYC/KYB), Ledgers-as-a-Service,
Workflows — the last explicitly covering "split payments and payouts, routing,
and scheduled transfers".

🚨 **Documented as *Coming Soon*: Payments-as-a-Service, Wallets-as-a-Service,**
Verifications-as-a-Service, Compliance-as-a-Service. The building block that
would make PayMongo a like-for-like replacement for xenPlatform's
accept-on-behalf flow is **not listed as released**.

⚠️ **Not determinable from public docs** — and each is a blocker for a primary
choice: which header or identifier selects the child account on a payment;
whether funds settle to the **child's** balance or the parent's; webhook
signature scheme, retry count and window; dispute/chargeback API.

✅ **Idempotency** — `Idempotency-Key` header, UUIDv4 recommended, **expires
after 24 hours**, creation endpoints only, replay returns the saved response,
and a reused key with different parameters is **rejected**.

✅ **Payment methods** — GCash, Maya, GrabPay, cards, online banking, BNPL, and
QR Ph across 30+ banks and e-wallets. Strong, and the QR Ph coverage is the best
of the two on paper.

### 2.3 Side by side, for uBid specifically

| | Xendit xenPlatform | PayMongo Platforms |
|---|---|---|
| PH marketplace support | ✅ mature, purpose-built | ✅ emerging, partly unreleased |
| Seller sub-accounts | ✅ owned **or managed** | ✅ linked accounts, parent→child |
| Provider holds seller funds | ✅ **managed sub-accounts** | ⚠️ settlement target unconfirmed |
| Accept on behalf of seller | ✅ `for-user-id` | ⚠️ Payments-as-a-Service *coming soon* |
| Split / platform fee | ✅ `split_rules`, PHP, flat or % | ✅ via Workflows |
| GCash / Maya / cards / banking | ✅ | ✅ |
| QR Ph | ✅ | ✅ (30+ banks, strong) |
| Seller payouts | ✅ Payouts API, PH banks + e-wallets | ✅ payouts/disbursements |
| Webhook auth | ✅ `x-callback-token` | ⚠️ unconfirmed |
| Webhook retry | ✅ 6×, 24h, **no retry after timeout** | ⚠️ unconfirmed |
| Idempotency | ✅ keys on POST/PATCH | ✅ 24h, creation only |
| Seller KYC via API | ✅ sub-account verification + webhooks | ✅ Onboarding-as-a-Service |
| Refunds / partial refunds | ✅ | ✅ documented guide |
| Disputes / chargebacks | ⚠️ confirm | ⚠️ not found in docs |
| Fees | ⚠️ commercial | ⚠️ commercial (~1.5% QR Ph, ~3.125% + ₱13.39 cards published) |
| Settlement timing | ⚠️ confirm | T+1 to T+3 typical |

## 3 · Recommendation

**Primary: Xendit (xenPlatform, managed sub-accounts).**
**Fallback: PayMongo (Platforms / Linked Accounts).**

The reason is not API quality — the owner's instruction was explicitly not to
choose on ease, and PayMongo's documentation is arguably the clearer of the two.
It is that **only Xendit currently documents, as released, the one thing the
architecture depends on**: accepting a payment on behalf of a seller such that
the funds land in that seller's own provider-held balance, with the platform
taking a fee by rule. That is the ruled architecture — regulated provider holds
merchant funds, uBid keeps the book — expressed natively.

PayMongo is a genuine fallback rather than a courtesy mention: its Linked
Accounts, Onboarding-as-a-Service and Workflows cover the same ground, and its
QR Ph reach is excellent. It becomes a live candidate the moment
Payments-as-a-Service ships or PayMongo confirms the four ⚠️ items in §2.2 —
**which is a question to ask them, not to infer.**

**Neither is selected in the sense of being integrated.** This is a
recommendation for approval.

### 3.1 What makes the choice reversible

The provider abstraction sits at exactly one place: a verified provider event is
translated into an `AllocationInput` and posted through the frozen
`recordCapture` / `recordRefund` / payout functions. Nothing provider-shaped
reaches the ledger. Swapping providers replaces the translator, not the book.

## 4 · The critical requirement: which event writes to the ledger

The open caveat from Phase 1 was "the capture path does not yet write ledger
entries". This is the design that closes it.

### 4.1 The authoritative trigger

**A verified provider webhook reporting a completed capture — and nothing
else.** Not the browser, not the cart-completion workflow, not an admin action.
The client is never consulted; the storefront's opinion that a payment succeeded
carries no weight at all.

### 4.2 The shape, and why it is shaped this way

    provider → POST /ubid/payments/webhook/:provider
      1. verify signature            (constant-time compare of x-callback-token)
      2. INSERT INTO ubid_payment_event   UNIQUE(provider, provider_event_id)
      3. return 200                  ← immediately, well inside 30s
      ────────────────────────────── acknowledged; the event can no longer be lost
      4. post to the ledger          (separately, retryably, idempotently)

Step 3 sits where it does **because of the Xendit timeout rule in §2.1**: an
event that takes longer than 30 seconds is marked Timeout and is *never
retried*. If posting to the ledger happened before the acknowledgement, a slow
query would not delay a payment — it would silently destroy one. So the handler
does the least work that makes the event durable, then answers.

An **inbox table** is what makes that safe. The event is persisted before it is
acknowledged, so "we said 200" and "we have the event" are the same fact.

    ubid_payment_event
      id, provider, provider_event_id, event_type, payload jsonb,
      signature_verified boolean not null,
      status  PENDING | POSTED | REFUSED | FAILED,
      received_at, posted_at, attempts, last_error
      UNIQUE (provider, provider_event_id)

### 4.3 Against the four failure modes named in the requirement

**Duplicate webhook → zero duplicate money.** Two defences, and the second is
the real one. The inbox `UNIQUE(provider, provider_event_id)` rejects the
duplicate delivery; and even if a duplicate were somehow admitted, every ledger
key derives from the provider's capture id, so `append` collides on
`UNIQUE(idempotency_key)` and writes nothing. **Proven already** in the frozen
core: replaying capture, refund and payout together moved the ledger by
−₱1,900 rather than −₱3,800.

**Out-of-order webhook → no corruption.** A refund arriving before its capture
finds `refundableMinor = 0` and is refused by the frozen cap. The event is
marked `PENDING`, not `FAILED`, and re-posted later; ordering is *recovered*
rather than assumed. This is why the cap must never be relaxed to accommodate
"the capture will arrive soon" — the refusal is the ordering mechanism.

**Crash mid-post → converges.** The inbox row and the ledger append occur in one
transaction, so a crash leaves the event `PENDING` with nothing written, or
`POSTED` with everything written. There is no state where half a payment is
attributed. Re-posting a `PENDING` event is safe by idempotency, so convergence
is by construction rather than by cleanup.

**Partial ledger posting.** `append` writes one payment's entries in a single
statement: seller shares and commissions land together or not at all. Combined
with `allocate` refusing to write when the shares miss the captured amount, a
half-attributed capture cannot exist.

### 4.4 Where allocation comes from

Unchanged from the frozen core, and deliberately so. The webhook supplies the
**amount and the fact of capture**; the split comes from the orders. A provider
capture confirms money moved; it does not decide whose it is.

## 5 · Provider lifecycle → ledger mapping

| provider event | ledger |
|---|---|
| payment succeeded / captured | `ORDER_PAYMENT` (uBid) + per seller `SELLER_GROSS`, `SHIPPING`, `UBID_COMMISSION` — all from `allocate` |
| capture failed / expired | nothing written; the order does not become money |
| refund succeeded | `REFUND` (debit) + `ADJUSTMENT` releasing commission in proportion |
| chargeback / dispute lost | `CHARGEBACK` debit — may drive the balance negative, by design |
| dispute won / reversed | `ADJUSTMENT` credit referencing the chargeback |
| payout requested | `PAYOUT_PENDING` — written **before** the transfer is asked for |
| payout succeeded | `PAYOUT`, state `SETTLED` |
| payout failed | `PAYOUT_FAILED`, releasing the hold |
| settled payout reversed | `PAYOUT_REVERSAL` linked to the original |

Every one of these entry kinds and both compensating behaviours are already
implemented and tested in `f83e9e7d`. **This ADR adds no ledger semantics** — it
only names which provider event triggers which existing posting.

## 6 · F-26 resolution

The documented "capture-check every 15 minutes / payout at 1 AM UTC" jobs are
**not** what should be built, and F-26 is resolved by replacing them rather than
implementing them.

- **Capture posting is event-driven**, not polled. A 15-minute poll would be
  slower, would duplicate what the webhook already tells us, and would invite
  exactly the double-posting the idempotency keys exist to prevent.
- **What *is* needed** is a **reconciliation sweep**, and for a different reason
  than the old job: Xendit stops retrying after 24 hours, and never retries a
  timed-out event at all. The sweep re-posts `PENDING` inbox rows and reports
  any provider transaction with no ledger counterpart. It is a **safety net over
  a push pipeline**, not the pipeline itself.
- **Payout timing is a business decision** (hold period, cadence), not the 1 AM
  cron the docs assert.

`PRODUCT.md` and `ARCHITECTURE.md` get corrected **after** this ships, so they
describe what exists. Writing cron jobs to make stale documentation true would
be building the wrong system to satisfy a sentence.

## 7 · Risks

1. 🚨🚨 **The 30-second timeout is not retried.** The single most dangerous fact
   found. Mitigated by acknowledge-then-post, and by the reconciliation sweep.
2. 🚨 **Xendit's split must leave room for fees or it fails at settlement** —
   after the buyer has paid. Commission modelling must account for provider fees.
3. 🚨 **PayMongo's key platform pieces are "coming soon"**; treating marketing
   as availability would strand the integration. Confirm before switching.
4. ⚠️ **Managed vs owned sub-accounts changes the regulatory posture**, and the
   BSP/OPS question from ADR-008 §5.3 remains a **pre-production legal gate**.
   Managed accounts should reduce uBid's exposure, but I am not qualified to
   rule on that and this ADR does not.
5. ⚠️ **Seller onboarding friction is a business risk, not a technical one.**
   Every seller needs provider KYC before they can be paid. A marketplace whose
   sellers cannot complete onboarding has a ledger full of balances it cannot
   settle. This deserves a pilot with real Filipino sellers before committing.
6. ⚠️ **Dispute/chargeback APIs are unconfirmed on both sides.**
7. ⚠️ **Provider fee schedules are commercial** and must be negotiated; the
   published rates are list prices.

## 8 · Proposed implementation sequence

Nothing below starts without approval, and steps 1–4 still move no money.

| # | step | credentials |
|---|---|---|
| 1 | `ubid_payment_event` inbox migration + verified-webhook route, signature checked, **no ledger posting yet** | no |
| 2 | Provider-event → `AllocationInput` translator, unit-tested against recorded fixtures | no |
| 3 | Posting worker: inbox → frozen `recordCapture` / `recordRefund`; failing-first tests for duplicate, out-of-order, crash-convergence | no |
| 4 | Reconciliation sweep + provider-vs-ledger comparison, proven to detect a seeded discrepancy in **both** directions | no |
| 5 | Sandbox integration, real provider events, no real money | sandbox |
| 6 | Seller onboarding/KYC flow in Seller Center | sandbox |
| 7 | Payout execution against sandbox, then the legal gate, then production | production |

## 9 · Rulings required

1. **Approve Xendit primary / PayMongo fallback**, or direct otherwise.
2. **Managed vs owned sub-accounts** — managed is recommended and matches the
   standing ruling; it is restated here because it is the decision that
   determines the regulatory posture.
3. **Commission rate**, still 0% in production and still owed from ADR-008.
4. **Hold period** before a seller's balance becomes `AVAILABLE`.
5. **Chargeback liability** — uBid or the seller.
6. **The BSP/OPS legal gate owner**, and when it is engaged.
