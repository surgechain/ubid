# ADR-008 · uBid Phase 1 — Payments, Marketplace Accounting, and Seller Payouts

**Status: DESIGN ONLY — no production code written. Awaiting owner approval.**
**Phase 1 of the [master roadmap](./UBID-MASTER-ROADMAP.md). Phase 0 closed at `f0bb70f8`.**

Everything in §1–§3 was read out of the running implementation and a restore of
the production database. Where the existing documentation disagrees with the
code, the code is quoted and the documentation is marked wrong.

---

## 1 · What actually exists today

### 1.1 The three facts that define Phase 1

Read from a restore of the production database, not from configuration:

| | value |
|---|---|
| registered payment providers | **`pp_system_default`** — and nothing else |
| payout accounts | **0** |
| payouts ever created | **0** |
| payments | 73, totalling **₱451,144.40 + €11,471** |
| captures | **0** |
| refunds | **0** |

`pp_system_default` is Medusa's no-op provider. Every peso above is an
authorisation against a provider that cannot move money. **No money has ever
moved through uBid.**

`apps/api/medusa-config.ts` registers no payment module and no payout provider.
`withMercur()` adds only RBAC and the core plugin — it does not supply either.
`packages/providers/payout-stripe-connect` exists in the repository and is
referenced by **nothing outside its own `package.json`**.

### 1.2 What upstream Mercur gives us, and what uBid changed

Of the 226 files uBid changed, the money-adjacent ones are all **pricing**:
price proposals, PHP offer price rules, the bargaining engine. uBid's only edit
to the checkout workflow is the overselling fix (`assertOfferAvailabilityStep`).

**The payment path is pure upstream Mercur. uBid has never modified it.**
Every defect in §2 is inherited, which also means fixing it upstream-style is
safe: we are not unwinding our own work.

### 1.3 The documentation is wrong about payouts

`docs/PRODUCT.md` and `docs/ARCHITECTURE.md` describe a capture-check job every
15 minutes, a daily payout job at 1 AM UTC, and a `payout.requested` event with
a subscriber running `createPayoutWorkflow`.

**None of that exists in this codebase.** There is no `jobs` directory anywhere
in `packages/core/src`. There is no `payout.requested` event. And
`createPayoutWorkflow` has **zero production callers** — the only references are
in `integration-tests/`. Every payout API route is `GET`.

Nothing in production can create a payout. This must be corrected in the docs
regardless of what Phase 1 builds.

---

## 2 · The marketplace accounting model, traced

### 2.1 The ₱10,000 worked example

Buyer pays ₱10,000. Seller A merchandise ₱6,000, Seller B merchandise ₱4,000.
Traced through `complete-cart-with-split-orders.ts`:

| stage | what the system actually does |
|---|---|
| **Buyer payment** | **one** `payment_collection` on the cart for ₱10,000, **one** `payment_session`. `authorizePaymentSessionStep({ id: paymentSessions![0].id })` — only the **first** session is ever authorised. |
| **Split** | items grouped by `item.offer.seller_id`; shipping methods grouped by which seller owns the shipping option. Order A total ₱6,000, order B total ₱4,000. **Shipping is correctly seller-attributed.** |
| **Seller share** | recorded as `order_transaction` rows, allocated *proportionally* from `payment.captures`: `proportion = order.total / payment.amount`. |
| **uBid commission** | `commission_line` per item: `amount = subtotal × rate ÷ 100` in BigNumber. Configured rate is **percentage 0**, so **every commission line is ₱0**. |
| **Seller balance** | **does not exist.** |

**The seller-share step produces nothing.** `payment.captures` is empty, so the
transform returns `[]`. Confirmed in production: **`order_transaction` has 0
rows** across all 111 orders.

This is not only a `pp_system_default` artefact. The capture allocation reads
`payment.captures` **at authorisation time**. Any real provider doing
authorise-now / capture-later also presents an empty `captures` array at that
moment — so wiring in a real provider would leave seller attribution **silently
empty**, with no error. This is the single most dangerous finding in the audit.

### 2.2 There is no seller balance — and it was deliberately removed

There is no balance, ledger, wallet, or escrow anywhere in the modules or
workflows. A `payout_balance` table **existed and was dropped** by upstream
migration `Migration20260317000000`, and is absent from the production database.

What survives is `commission_line` — a *calculation record*, not an account.
Seller "balance" is derived once, at payout time, inside `createPayoutWorkflow`:

    amount = order.total − Σ(commission_lines for that order)

Per order. No running account, no adjustments, no holds, no reversals.
**Movement ② of the three has no primitive at all.**

### 2.3 The edge cases, answered from code

| scenario | what happens today |
|---|---|
| **Only Seller A's item refunded** | `refundPaymentWorkflow` refunds against the **shared cart payment**. Commission is not recalculated (`refreshOrderCommissionLines` fires only on cart completion and order-edit-confirmed). No per-seller economics exist to adjust. |
| **Order cancelled before capture** | raw Medusa `cancelOrderWorkflow`. Nothing touches commission or payout. Harmless today only because nothing was captured or credited. |
| **Refund after balance credited** | there is no balance to debit. |
| **Seller already paid, then refund/chargeback** | **nothing reverses a payout.** Grep for reverse / reversal / clawback / negative across the commission and payout modules and workflows returns **zero hits**. The money is gone and no record says so. |
| **Deal Check / negotiated pricing** | flows through correctly as a lower `item.subtotal`, so commission and order total follow it. This is the one edge case that is already sound — because uBid built it. |
| **Flash / promotional pricing** | same mechanism (`price_list` + `rules:{offer_id}`), so it will inherit the same correctness. |
| **Shipping for different sellers** | correctly split per seller. Commission on shipping is charged **only** from the default rate and only when `include_shipping` is on — currently off. |

---

## 3 · What exists but is unsafe

### 🚨🚨 3.1 A seller can refund another seller's money

`POST /vendor/payments/:id/refund` accepts `amount: z.number().optional()` —
**no cap, no scoping**. Its guard, `validateSellerPayment`, resolves the payment
to its cart and then checks only that the seller owns **one of that cart's
orders**. Its own comment says why: the payment collection is shared across all
split orders.

So in the ₱10,000 cart, **Seller B can refund the full ₱10,000**, including
Seller A's ₱6,000. Structurally identical to the Phase 2A defect where one
seller's price edit deleted another seller's price.

It is inert **only** because `pp_system_default` never captures. **Phase 1 arms
it.** This must be fixed before any provider is connected, not after.

### 🚨 3.2 Seller attribution is computed at the wrong moment

§2.1. Reading `payment.captures` during authorisation means the correct-looking
code produces zero rows under every realistic provider configuration.

### 🚨 3.3 Float conversion at the commission boundary

The commission service does its arithmetic in `MathBN` (correct) and then
returns `MathBN.convert(amount).toNumber()` — a JavaScript float. Safe at
current peso magnitudes, but it is a float in an accounting path and should not
survive into the ledger.

### 3.4 PHP is not a store currency

`store_currency` contains **eur (default) and usd**. The Philippines region
exists with `php` and 1,220 PHP prices exist, but PHP is not registered at store
level and the default region is Europe/EUR. All amounts are currently whole
units with no fractional rows.

---

## 4 · Proposed architecture

### 4.1 The governing principle

**The ledger is the foundation, not the provider.** A payment provider without a
ledger gives you real money and no defensible account of whose it is. Steps 1–5
of the sequence in §8 need no provider at all.

### 4.2 The three systems, kept separate

    A. BUYER PAYMENT          B. MARKETPLACE LEDGER          C. SELLER PAYOUT
    buyer → provider → uBid   order → seller gross           available balance
    (authorise, capture,      → uBid commission              → payout provider
     refund, chargeback)      → refunds / adjustments        → bank / e-wallet
                              → available balance
    ── provider-facing ──     ── uBid's own truth ──         ── provider-facing ──
    swappable                 NEVER swappable                swappable

A and C are **different integrations** and may be different vendors. B is
uBid's own book of record and must not be derived from any provider dashboard.

### 4.3 The ledger

Append-only journal. Entries are immutable; corrections are new entries.
Balance is **always** a sum over entries, never a stored mutable column.

    ubid_ledger_entry
      id                  text pk
      seller_id           text            -- null for uBid-side entries
      order_id            text null
      order_group_id      text null
      currency_code       text
      amount_minor        bigint          -- SIGNED integer minor units. never float.
      kind                enum
      state               enum            -- PENDING | AVAILABLE | SETTLED | REVERSED
      reference           text            -- provider capture id, refund id, payout id
      idempotency_key     text            -- UNIQUE. the duplicate-credit defence.
      created_at          timestamptz
      metadata            jsonb

    kind ∈ { ORDER_PAYMENT, SELLER_GROSS, UBID_COMMISSION, SHIPPING,
             REFUND, ADJUSTMENT, PAYOUT_PENDING, PAYOUT, PAYOUT_FAILED,
             CHARGEBACK, RESERVE_HOLD }

Rules that make it a ledger rather than a log:

1. **Every entry is signed**; credits and debits are the same table.
2. **`UNIQUE(idempotency_key)`** is the duplicate-webhook defence, enforced in
   **DDL** — not in application code. (The Phase 0 / P3 lesson: uniqueness that
   lives in code is not uniqueness.)
3. **Double-entry**: every buyer payment writes a balanced set —
   `ORDER_PAYMENT` (uBid) + `SELLER_GROSS` per seller + `UBID_COMMISSION`
   per seller. The set sums to zero. A reconciliation test asserts that.
4. **`amount_minor` is a signed integer in minor units.** PHP centavos. No
   floats anywhere in the accounting path.
5. **Availability is a state, not a table**: `available = Σ entries where
   state = AVAILABLE`. Holds are `PENDING` entries, not deletions.

### 4.4 Where entries are written

**At capture, never at authorisation.** The capture webhook is the trigger, keyed
idempotently on the provider's capture id. This directly fixes §3.2.

### 4.5 Payout

`PAYOUT_PENDING` is written **in the same transaction** as the transfer request,
so a crash between the two cannot pay twice. The provider webhook then resolves
it to `PAYOUT` or `PAYOUT_FAILED`. Payout amount is drawn from **available
ledger balance**, never recomputed from `order.total − commission`.

---

## 5 · Philippine provider architecture

Filipino buyers expect **GCash (≈76 M users) and Maya (≈47 M users)** first,
then cards, online banking and QR Ph. E-wallet fees run roughly 1.5–2.5%;
settlement is typically T+1 to T+3.

### 5.1 Candidates — CORRECTED

An earlier draft of this document said PayMongo was "not a marketplace product".
**That was wrong and is corrected here.** PayMongo now ships a Platforms
product with sub-account onboarding, payment splitting, platform fees and
merchant payouts. Both candidates stay open.

| | checkout | marketplace split | seller payouts |
|---|---|---|---|
| **Xendit** (xenPlatform) | GCash, Maya, cards, banking, QR Ph | merchant sub-accounts, split/routed payments, platform fees | xenPayout / Payouts API to PH banks + e-wallets |
| **PayMongo** (Platforms) | GCash, Maya, cards, bank transfers, QR Ph (30+ banks/e-wallets) | sub-account onboarding, payment splitting, platform fees | merchant payouts |

Both cover movements A and C. Neither is selected, and the comparison that
decides it is commercial rather than technical: effective PH fee schedules,
marketplace onboarding and KYC friction for small Filipino sellers, settlement
timing, chargeback/dispute handling, and reconciliation exports.

### 5.2 The architecture that makes the choice reversible

Owner ruling: **prefer the architecture where a regulated provider holds and
routes merchant balances through sub-accounts**, rather than uBid pooling seller
cash. uBid keeps its own ledger regardless.

That division is the point. Provider sub-accounts decide where the money
physically sits; the ledger decides what uBid believes it owes. If those two
ever disagree, the disagreement is the finding -- which is only possible if the
book of record is ours. **A provider's split is an implementation of a ledger
entry, never a replacement for one.**

### 5.3 ⚖️ A regulatory question that needs a human, not me

The current architecture is **custodial**: the buyer pays uBid, and uBid owes
the sellers. In the Philippines, entities that operate payment systems or hold
funds on behalf of others fall under BSP oversight — the National Payment
Systems Act (R.A. 11127) and Operator of Payment System registration, with
Electronic Money Issuer rules in scope depending on structure.

**I am not qualified to rule on whether uBid needs OPS registration, and this
document does not.** It is flagged because the architecture choice in §4.2
determines the answer: a provider-split model where funds route to seller
sub-accounts has a materially different regulatory profile from uBid holding a
pooled balance. **This needs Philippine counsel before launch, and the answer
may change the design.** It is cheaper to ask now than after the ledger is
built.

---

## 6 · Security invariants

Permanent, testable, and each one traceable to something that has actually gone
wrong in this codebase or a neighbouring lane.

1. **The browser cannot determine a payable amount.** Prices resolve server-side
   from the pricing module. (uBid already fixed this once — `69397e1a`.)
2. **A seller cannot credit their own balance.** No vendor route writes a ledger
   entry; only capture and payout webhooks do.
3. **A seller cannot read or modify another seller's ledger entries.** Enforced
   by `seller_id` scoping in the route layer *and* asserted by test.
4. **A seller cannot refund beyond their own order's economics.** Directly fixes
   §3.1. A refund is capped at that seller's captured share, minus refunds
   already issued.
5. **Payment and payout webhooks are authenticated** — provider signature
   verified before any ledger write.
6. **A duplicate webhook cannot create a duplicate credit** — `UNIQUE`
   constraint on `idempotency_key` in DDL, proven by replaying the same webhook.
7. **The same order cannot be captured twice.**
8. **A seller cannot withdraw unavailable funds** — payout is bounded by
   `Σ AVAILABLE`, checked inside the same transaction that writes
   `PAYOUT_PENDING`.
9. **A refund reverses the correct seller's economics** — gross and commission
   both, for that seller only.
10. **A negotiated Deal Check price cannot alter another seller's economics** —
    the entitlement is offer-scoped. (`c38dc6b6`, `085caaa3` — scoping by
    `offer_id`, never `region_id`.)
11. **All money is signed integer minor units.** No float in any accounting
    path, including at module boundaries (§3.3).
12. **Every peso is traceable**: for any order, the ledger entries sum to zero
    across buyer payment, seller gross, commission, refunds and payouts.
13. **A payout is written before it is requested**, never after.
14. **An absent ledger is not an empty ledger** — a read that cannot reach the
    journal fails closed. (Carried from the CLOB lane, where recovering an
    absent journal as empty silently refunded every fee.)

---

## 7 · Acceptance-test plan

Failing-first, and each test must be shown to fail before it passes.

- **The ₱10,000 split**: two sellers, assert the exact ledger set and that it
  sums to zero.
- **Negative control on every invariant** in §6 — a test that cannot fail proves
  nothing. Specifically: seller B attempts to refund seller A's share and is
  **refused**, asserted on the refusal, not on the victim's row. *(Phase 0's
  seller-mandate defect was masked exactly this way.)*
- **Duplicate webhook replay** — same capture delivered twice, one credit.
- **Authorise-then-capture-later** — proves §3.2 is fixed; attribution must
  appear at capture, not authorisation.
- **Partial refund of one seller's item** in a multi-seller order.
- **Refund after payout** — must produce a negative/`CHARGEBACK` entry, never a
  silent loss.
- **Crash between `PAYOUT_PENDING` and the transfer request** — no double pay.
- **Reconciliation**: ledger sum == provider balance, proven in **both**
  directions.
- **Regression**: the existing 145 assertions stay green.

---

## 8 · Implementation sequence

Steps 1–5 require **no payment provider**, so provider selection stays deferred.

| # | step | provider needed |
|---|---|---|
| 1 | PHP store currency + commission configuration | no |
| 2 | Ledger module, migrations, DDL uniqueness — **shadow mode**: write entries, pay nobody | no |
| 3 | **Fix the refund authorisation defect (§3.1)** | no |
| 4 | Move seller attribution to capture time (§3.2) | no |
| 5 | Payout trigger driven by ledger balance; correct the docs in §1.3 | no |
| 6 | Provider integration behind Medusa's interface | yes |
| 7 | Reconciliation gate, proven both ways | yes |

**Step 3 is not negotiable before step 6.** Connecting a provider to a system
where any seller can refund any other seller's money turns a dormant defect into
a live one.

---

## 9 · Rulings required

1. **Custodial vs provider-split** (§5.2) — and the BSP question in §5.3, which
   needs Philippine counsel, not an engineering decision.
2. **Commission rate.** It is 0% today and there is no cost column, so uBid
   currently earns nothing per transaction.
3. **Payout cadence and any hold period** before funds become `AVAILABLE`.
4. **Chargeback liability** — uBid or the seller.

