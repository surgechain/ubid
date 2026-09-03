# ADR-005 — Buyer Price Negotiation (PriceProposal)

**Status: APPROVED by the owner. DESIGN ONLY — no PriceProposal entity, route or UI is implemented.**
The P0 pricing prerequisites are now fixed and regression-proven; implementation of PriceProposal itself
is not started and awaits a further instruction.

Cross-checked against the live Mercur/uBid architecture on 155.117.40.122, not designed in the
abstract. Every mechanism below names the file, table or workflow it reuses.

---

## 0. Naming — settled before anything else

`Offer` is already a load-bearing Mercur commerce entity: module `packages/core/src/modules/offer`,
table `offer`, `MercurModules.OFFER`, link tables `cart_line_item_offer_offer` and
`order_order_line_item_offer_offer`, and a mandatory `offer_id` in the cart pricing context. It is
**the seller's listing**.

| Term | Meaning | Identifier |
|---|---|---|
| **SellerOffer** | a seller's listing of a variant: their price, their stock | existing `offer` |
| **PriceProposal** | a buyer's proposed purchase price against one SellerOffer | **new** `price_proposal` |

The negotiation entity is never called Offer anywhere — not in tables, modules, routes, events or
UI copy. Buyer-facing copy may still say "Make an offer"; the domain model says PriceProposal.
New module id: `MercurModules.PRICE_PROPOSAL = "price_proposal"`.

The storefront already ships a live `ComingSoon` page at `/{locale}/make-an-offer` promising
exactly this: propose a price, seller accepts/declines/counters, accepted proposals become a normal
order. That page is the public promise this design must satisfy, and becomes the real feature.

---

## 1. The one rule everything else serves

> **A PriceProposal targets a specific SellerOffer, never a CanonicalProduct.**

The buyer is negotiating with **one seller** over **that seller's** price and stock. No proposal may
read, alter or reference another seller's SellerOffer. This is the same tenancy boundary the
marketplace already enforces, and it is why `offer_id` — not `variant_id`, not `product_id` — is the
target of a proposal.

Corollary, learned the hard way: every offer on a variant shares that variant's `PriceSet`. A
negotiated price must therefore never be written as a plain price row in that shared set, or it
becomes another instance of the cross-seller defect fixed in `085caaa3`.

---

## 2. Prerequisites — must be true before any implementation

| # | Prerequisite | Status |
|---|---|---|
| **P0-1** | No buyer-controlled field may determine the authoritative price | ✅ **done** `69397e1a` — now 7 injection shapes + cross-offer, regression 23/24 |
| **P0-2** | Offer price reads must exclude negotiated / price-list prices | ✅ **done** — `readOfferPrices` filters `price_list_id IS NULL` |
| **P0-3** | A price-list price must survive a base-price edit | ✅ **done** — but **not the defect originally described**; see below |

### What P0-3 actually was

The originally stated defect — companion-price preservation feeding price-list prices back into
`updatePriceSets` and duplicating them as base prices — **did not reproduce.** Built as a fixture
(seller A base ₱1250, negotiated ₱900, seller B base ₱1490 on one PriceSet) and edited A's base
price: the negotiated price survived intact, no duplicate row, seller B untouched. The query graph
does not return price-list prices as companions, so the inferred hazard was not real.

The **real** adjacent defect was found by testing the next case: a negotiated price that is
**linked to the offer** (`offer_offer_pricing_price`) counts as *owned* by that offer, so a routine
base-price edit — which naturally does not pass it back — **deleted it**. Proven: negotiated ₱900 →
`GONE`, base → ₱1400. Fixed by excluding price-list prices from `ownedIds`, so a base-price write
can never own, and therefore never delete, a negotiated or promotional price. Acceptance test **6d**
failed first (`negotiated=₱GONE`) and now passes (`negotiated=₱900`, base ₱1888).

**Accuracy note:** P0-2's impact is *order-dependent*, not a silent overwrite. The read returns both
prices (proven: `'1999\n900'`), and which is treated as the listing price depends on row order;
`assertOfferPriceOwnership` would turn the worst case into a failed sync rather than corrupted money.
It is fixed because "the seller's price" must never be ambiguous — the substrate Flash Deals and
PriceProposal both depend on.

### Pricing substrate — proven coexistence

One PriceSet now demonstrably carries, without interference:

| price | owner | proven by |
|---|---|---|
| base ₱1250 → ₱1999 | seller A's listing | tests 6, 6c |
| negotiated ₱900 | a single buyer's entitlement | tests 5b, 6b, 6d |
| base ₱1490 | seller B's listing | tests 3, 6 |

A Flash Deal price is the same shape as the negotiated price — a price-list price on the same set —
so the same guards cover it.

**P0-1** was found while cross-checking this design's checkout contract. `unit_price` was accepted
from the client on add-to-cart and reached a completed order — a buyer could pay any amount. Fixed,
with failing-first regression check 23. The negotiation design **must not reintroduce** a
client-supplied price by any route.

**P0-2.** `readOfferPrices` (`apps/api/src/lib/ubid-shopify/offer-writes.ts`) selects every price
carrying an `offer_id` rule, with no `price_list_id IS NULL` filter. A negotiated price that carries
an `offer_id` rule would be read as *the offer's* price, and `setOfferPhpPrice` would then rewrite
or drop it during a Shopify sync — a seller's routine catalogue sync could silently destroy or
publish a negotiated price. Any price read that means "this seller's public price" must exclude
price-list and proposal-scoped prices.

**P0-3.** The companion-price preservation added in `085caaa3` reads a price set's other prices via
the query graph and hands them back to `updatePriceSets`. Medusa's `updatePriceSets_` only considers
prices where `price_list_id IS NULL`; a price-list price passed back would not be found in
`existingPricesMap` and would be classified as a **create**, duplicating it as a base price. No live
price-list prices exist today (the 6 in the database are soft-deleted), so there is no damage now —
but this feature introduces them onto variants that have offers, which is precisely the trigger.
Required spike before build: confirm whether `price_set.prices` in the graph returns price-list
prices; if it does, exclude them from the companion set.

---

## 2b. Owner rulings (approved — binding on implementation)

**Ruling 1 — Inventory.** Option B approved. **Acceptance does not reserve inventory.** Reservation
begins only through the normal checkout path. An accepted proposal grants *a time-limited right to
purchase at a negotiated price*, never ownership of stock — reserving on acceptance would make
stock-denial cheap and let abandoned negotiations starve ordinary buyers. Buyer UI must read:
**"Offer accepted — price guaranteed until [time], while stock lasts."**

**Ruling 2 — Seller floor is PRIVATE.** Buyers never see the floor, auto-reject threshold,
auto-accept threshold or negotiating range. A below-floor proposal returns something generic —
*"This offer is too low. Try a higher amount."* The threshold is never revealed, and must not leak
through **response timing or API response differences** either.

**Ruling 3 — Counters.** Immutable versioning approved, modelled as a `NegotiationThread` containing
immutable `PriceProposalVersion` rows, each recording proposer, amount, quantity, timestamp,
expiration and state. Acceptance targets one exact version id; a superseded version can never be
accepted afterwards. Never mutate a historical amount.

**Ruling 4 — Entitlement.** The price-list/rule approach is approved in principle. The server may add
`price_proposal_id` to the pricing context **only** after verifying all of: the authenticated buyer
owns it; that exact version is accepted; it has not expired; it targets this SellerOffer; the
requested quantity is permitted; the SellerOffer is still active; and sufficient inventory remains.
Checkout and completion **re-derive the price server-side** — the stored cart unit price is never
trusted.

**Permanent invariant.** *No buyer-controlled field may determine the authoritative checkout price.*
The only legitimate custom-pricing paths are explicit, server-authorised mechanisms.

**Expiration** uses server timestamps; a UI countdown is informational only. If a browser sits open
past expiry, checkout reverts to the valid public price or requires the buyer to accept the changed
state explicitly — it never silently charges something different.

**Accepted but out of stock** displays **"Accepted — item sold out"**. A proposal targets one
SellerOffer and is **never rerouted to another seller**.

**Seller configuration, V1:** `Accept offers: ON/OFF`, optional private `Minimum proposal`, optional
`Proposal expiration`. Auto-accept stays schema-present and **inert**; the seller accepts, counters
or declines manually. Deterministic automatic negotiation may follow once real behaviour is observed.

**Auditability.** History is append-oriented and must record creation, counter, acceptance,
rejection, withdrawal, expiration, checkout consumption, stock failure and administrative
intervention. The accepted price and version are never lost after purchase, and order evidence must
trace: `SellerOffer → NegotiationThread → accepted PriceProposalVersion → pricing entitlement →
cart line → order line`.

---

## 3. Architecture — reuse, do not rebuild

The negotiated price is **never** a number carried by the client, and **never** a mutation of the
public SellerOffer price. It is a *server-resolved pricing context*.

### 3.1 Why this works: the pricing engine already does exactly this

Two facts established by reading the running system:

1. **Mercur already extends the pricing context with a custom attribute.**
   `packages/core/src/workflows/cart/hooks/set-pricing-context.ts` injects `offer_id` into the
   pricing context on **three** hooks — `addToCartWorkflow`, `updateLineItemInCartWorkflow` and
   `refreshCartItemsWorkflow` — and refuses any line that cannot resolve one.
2. **A price applies only when every one of its rules matches.** The pricing repository resolves
   `price.rules_count = 0 OR pr_stats.matched_count = price.rules_count`, and the same for price
   lists (`pl.rules_count = 0 OR pl.rules_count = matched`).

Together these are an entitlement primitive that is already in production. A price whose rules the
public context cannot satisfy is **invisible and unusable** to everyone else.

Because `refreshCartItemsWorkflow` re-prices the cart, the negotiated price is **re-derived from the
server at every cart refresh and at completion** — it is never trusted from the stored cart row.
This is the property the checkout contract needs.

### 3.2 The entitlement

On acceptance the server creates a **per-proposal price list**:

- `price_list` — `type: 'sale'`, `status: 'active'`, `ends_at` = the entitlement deadline.
  Expiry is enforced by the pricing engine itself, not only by application code.
- one `price` inside it, on the SellerOffer's variant price set, carrying a price rule
  `{ offer_id: <the SellerOffer> }` — the mechanic already proven for seller-scoped pricing.
- a `price_list_rule` `{ attribute: 'price_proposal_id', value: <proposal id> }`.

`set-pricing-context.ts` gains a second attribute alongside `offer_id`: `price_proposal_id`, added
**only** by the server, and only after it has verified — server-side, per request — that the
authenticated customer owns an `ACCEPTED`, unexpired proposal for that SellerOffer, with quantity
available. The browser never supplies it and cannot forge it: an id alone is useless without an
ACCEPTED proposal owned by that customer.

Consequences, each of which is a requirement the owner asked to prove:

- **Buyer A pays ₱900 while Buyer B sees and pays ₱1,200 simultaneously.** B's context carries no
  `price_proposal_id`, so the proposal price cannot resolve for B. Nothing about the public
  SellerOffer changed.
- The public SellerOffer price is **never rewritten**, so no other seller's price is touched — the
  `085caaa3` class of defect cannot recur through this path.
- Expiry is structural (`ends_at`), so an expired entitlement stops pricing even if a cleanup job
  never runs.

**Alternative considered and rejected:** a customer group per buyer with a group-scoped price list.
Mercur has `createSellerCustomerGroupsWorkflow`, so it is expressible — but it creates a permanent
identity object per negotiation, and group membership is a coarser, longer-lived grant than a
single-purchase entitlement. Rejected as heavier and harder to expire.

**Alternative considered and rejected:** writing the negotiated amount as a plain price row in the
shared variant price set. Rejected: it collides with seller price reads (P0-2) and puts negotiated
money in the exact structure that caused the cross-seller wipe.

---

## 4. Entities and schema

New module `packages/core/src/modules/price_proposal`, following the `offer` module layout
(`models/`, `migrations/`, `service.ts`, `index.ts`).

### 4.1 `price_proposal`

| column | type | notes |
|---|---|---|
| `id` | text PK | `pprop_…` |
| `thread_id` | text | groups a negotiation; equals the first proposal's id |
| `version` | int | 1, 2, 3 … within a thread |
| `parent_id` | text null | the proposal this one answers |
| `offer_id` | text | **the SellerOffer being negotiated** |
| `seller_id` | text | denormalised from the SellerOffer, for tenancy filters |
| `customer_id` | text | the buyer |
| `variant_id` | text | denormalised, for inventory checks |
| `proposed_by` | enum | `buyer` \| `seller` |
| `amount` | numeric | proposed unit price |
| `currency_code` | text | must equal the SellerOffer's selling currency |
| `quantity` | int | units the proposal covers; default 1 |
| `status` | enum | see §5 |
| `expires_at` | timestamptz | proposal expiry |
| `entitlement_price_list_id` | text null | set on acceptance |
| `entitlement_expires_at` | timestamptz null | purchase deadline after acceptance |
| `order_id` | text null | set when purchased |
| `decline_reason` | text null | |
| `created_at` / `updated_at` | timestamptz | |

Indexes: `(offer_id, status)`, `(customer_id, status)`, `(seller_id, status)`,
`(thread_id, version)`, and a **partial unique index** enforcing at most one live proposal per
thread: `UNIQUE (thread_id) WHERE status IN ('OPEN','COUNTERED_PENDING')`.

> Partial-index lesson from Phase 2A: any `ON CONFLICT` against a partial unique index **must**
> repeat the predicate, or Postgres refuses it as an arbiter.

### 4.2 `price_proposal_policy` — seller controls

One row per SellerOffer, or per seller as a default, resolved offer → seller → platform.

| column | notes |
|---|---|
| `seller_id` / `offer_id` | scope |
| `enabled` | proposals accepted at all |
| `min_amount` / `min_percent_of_price` | floor, absolute or relative |
| `auto_reject_below_threshold` | silently/explicitly reject below the floor |
| `proposal_ttl_hours` | how long a buyer proposal stays OPEN |
| `entitlement_ttl_hours` | how long an accepted price is purchasable |
| `max_open_per_buyer` / `cooldown_minutes` | abuse controls (§9) |
| `auto_accept_at_or_above` | **present in schema, inert** |

**Automatic acceptance is not implemented.** The column exists so the shape is stable, and is
ignored by every code path until the owner explicitly approves it.

### 4.3 `price_proposal_event` — append-only audit

`(id, proposal_id, thread_id, actor_type, actor_id, type, payload jsonb, at)`. Every transition
writes one. This is the evidence trail for "what price was actually agreed, by whom, when" and the
defence against a disputed or forged accepted price.

---

## 5. State machine

```
                    ┌─────────────────────────────────────────────┐
                    │                                             ▼
  (buyer proposes) OPEN ──seller accepts──> ACCEPTED ──buyer checks out──> PURCHASED
                    │  │                        │
                    │  │                        └──entitlement lapses──> EXPIRED
                    │  ├──seller declines─────> REJECTED
                    │  ├──buyer withdraws─────> WITHDRAWN
                    │  ├──ttl lapses──────────> EXPIRED
                    │  └──seller counters────> COUNTERED   (terminal for THIS version)
                    │                              │
                    │                              └──creates v+1, proposed_by='seller', OPEN
                    │                                        │
                    └────────────────────────────────────────┘
                       buyer accepts counter  → that version ACCEPTED
                       buyer counters back    → v+2, proposed_by='buyer', OPEN
```

### 5.1 Ruling: **COUNTERED creates a new version; it never mutates the original**

Recommended, and the reason matters:

- **Money records must be immutable.** If a counter mutated `amount` in place, an accepted price
  could differ from the amount the other party saw when they clicked accept. Versioning makes
  "accept" refer to a specific immutable row.
- **It removes a race.** Buyer accepting v1 while the seller counters is otherwise a
  read-modify-write conflict on one row. With versions, the buyer's accept targets `v1`, and the
  guard is simply "v1 is no longer the live version" — a deterministic, explainable rejection.
- **Audit and UX.** The thread renders as a conversation with real history.

`COUNTERED` is terminal for the version it names. Exactly one version per thread is live at a time,
enforced by the partial unique index in §4.1.

Terminal states: `REJECTED`, `WITHDRAWN`, `EXPIRED`, `PURCHASED`, and `COUNTERED` (for its version).
`ACCEPTED` is the only state that grants an entitlement, and it is time-boxed.

---

## 6. Inventory semantics — analysis and recommendation

**How the system behaves today (established, not assumed):** reservations are created at **cart
completion**, by `reserveInventoryStep` inside `complete-cart-with-split-orders.ts`. Adding to a cart
reserves nothing. Regression check 19 asserts `inventory_level.reserved_quantity` agrees with live
reservations.

### Option A — reserve on acceptance

*For:* an accepted price is honourable; the buyer cannot lose the unit while paying.
*Against:*
- **Inventory starvation is trivially cheap.** Proposals are free to make. A buyer — or a competitor
  — gets acceptances and never pays, holding stock hostage for the entitlement window. The abuse
  controls in §9 limit proposals, but any acceptance-reserves model converts a *seller's own click*
  into a stock lock.
- It contradicts the platform's reservation model, which ties reservations to orders; a reservation
  with no order is a new object needing its own release, expiry and reconciliation, and regression
  check 19 would need to learn about it.
- Sellers with one unit and several interested buyers cannot accept more than one proposal, which is
  usually the opposite of what a seller wants.

### Option B — reserve at checkout (**recommended**)

*For:*
- Matches the existing architecture exactly: entitlement changes **price**, not **stock**.
- No starvation: an accepted proposal costs the seller nothing until money moves.
- A seller may accept several proposals on the same unit and let the first buyer to pay win —
  normal marketplace behaviour, and a seller's choice rather than a system limitation.

*Against:* an accepted proposal can become unfulfillable. This must be designed for, not hidden.

### Recommendation

**Adopt Option B**, with the loss path made explicit rather than silent:

- Acceptance grants a **priced purchase right, not a stock claim**, and the UI says so in those
  terms ("Accepted — first to check out gets it" when `available < Σ accepted`).
- At checkout the existing reservation step is the single arbiter; whoever completes first wins, on
  the same code path as any other order. No new race is introduced.
- A proposal whose stock is gone moves to `EXPIRED` with reason `inventory_unavailable`, the buyer
  is told immediately, and the entitlement price list is deactivated.
- The seller sees, before accepting, how many units remain and how many acceptances already stand
  against them.

A seller-configurable **short hold** on acceptance is the natural future enhancement — it is
Option A scoped to minutes. It is deliberately **not** in this design and would need owner approval,
the same way automatic acceptance does.

---

## 7. Checkout integration

Reusing the existing path end to end; no parallel checkout.

1. Buyer opens an ACCEPTED proposal and starts checkout. The line is added with
   `POST /store/carts/:id/line-items { offer_id, quantity }` — **the existing route, with no price
   field** (P0-1 removed it).
2. The server, in `set-pricing-context.ts`, adds `price_proposal_id` **only** after verifying, for
   this request: the proposal exists; `status = ACCEPTED`; it belongs to the authenticated customer;
   its `offer_id` matches the line; `entitlement_expires_at` is in the future; and the line quantity
   does not exceed the proposal quantity.
3. Medusa resolves the price. The per-proposal price list matches; the negotiated amount is used.
4. `refreshCartItemsWorkflow` re-runs the same hook on every cart change, so the price is re-derived,
   never remembered.
5. `complete-cart-with-split-orders` reserves inventory, splits per seller and creates the order
   group exactly as today.
6. On success the proposal moves to `PURCHASED` with `order_id`; the entitlement price list is
   deactivated in the same transaction.

**Quantity.** The entitlement is quantity-bound. If the buyer edits the cart line above the
negotiated quantity, the excess must not receive the negotiated price. Recommended: refuse the
update with a clear message rather than silently mixing prices in one line, because a single line
item carries one `unit_price`.

**Commission.** `commission_line` is computed from the order line total, so a negotiated price
automatically reduces the commission basis. This is correct — commission is charged on what was
actually paid — and must be asserted in acceptance, not assumed.

**Multi-seller carts.** A cart may hold a negotiated line from seller A and a normal line from
seller B. Because the entitlement is scoped by `offer_id` **and** `price_proposal_id`, seller B's
line cannot borrow A's price.

---

## 8. Authorization matrix

Server-enforced. "Own" means the row's `customer_id` / `seller_id` matches the authenticated actor.

| Action | Buyer (owner) | Buyer (other) | Seller (owns SellerOffer) | Seller (other) | Admin |
|---|---|---|---|---|---|
| Create proposal on a SellerOffer | ✅ | ✅ (their own) | ❌ | ❌ | ❌ |
| Read proposal | ✅ own | ❌ 404 | ✅ on own SellerOffer | ❌ 404 | ✅ |
| List proposals | ✅ own only | — | ✅ own SellerOffers only | — | ✅ |
| Accept a buyer proposal | ❌ | ❌ | ✅ | ❌ | ❌ |
| Decline | ❌ | ❌ | ✅ | ❌ | ❌ |
| Counter | ✅ (a seller counter) | ❌ | ✅ (a buyer proposal) | ❌ | ❌ |
| Accept a seller counter | ✅ | ❌ | ❌ | ❌ | ❌ |
| Withdraw | ✅ own | ❌ | ✅ own counter | ❌ | ❌ |
| Change policy | ❌ | ❌ | ✅ own | ❌ | ✅ |
| Use entitlement at checkout | ✅ own | ❌ | — | — | — |

Cross-tenant reads return **404, never 403** — consistent with Phase 2A, where a 403 would confirm
the row exists. Seller identity is taken from the authenticated seller context, never from a
client-supplied header.

---

## 9. Threat model and controls

| Threat | Control |
|---|---|
| **Checkout price substitution** | No price field on any store route (P0-1). Price is resolved server-side; the client can only name a SellerOffer and a quantity. |
| **Forged accepted price** | The amount lives only in the `price_proposal` row and the price list the server created from it. Nothing client-supplied contributes to it. |
| **Replay of an entitlement** | Single-use: `PURCHASED` is terminal and the price list is deactivated in the same transaction as the order. Reuse finds no active list. |
| **Expired proposal checkout** | Enforced twice: `ends_at` on the price list (engine-level) and an explicit check before the context attribute is added. |
| **Cross-seller authorization** | A proposal names one `offer_id`; every mutation re-checks `seller_id`. No path writes another seller's SellerOffer. |
| **Cross-buyer access** | Ownership check on every read/write; 404 on miss. The entitlement is inert without an ACCEPTED proposal owned by that customer. |
| **Changing a proposal after acceptance** | Rows are immutable; a counter is a new version. Accept targets a specific version id. |
| **Proposal spam** | `max_open_per_buyer` per SellerOffer, per-buyer cooldown, and a rate limit on the create route. Below-floor proposals may auto-reject without notifying the seller, so spam costs the seller no attention. |
| **Price manipulation / discovery** | Proposal amounts are never public; a buyer cannot see others' proposals. Only the seller sees amounts on their own SellerOffer. |
| **Inventory races / duplicate purchase** | The existing reservation step at completion is the only arbiter; the loser gets a clear failure and an `EXPIRED (inventory_unavailable)` proposal. |
| **Seller changes their listing price while a proposal is open** | The proposal targets a SellerOffer, not a price. A public price change does **not** silently alter an open proposal; the seller sees the current price when acting, and an accepted entitlement is unaffected because it is its own price list. |
| **SellerOffer unpublished / deleted / source-deleted** | Open proposals move to `EXPIRED (listing_unavailable)`; accepted entitlements are deactivated. Reuses the Phase 2A withdrawal marker (`metadata.ubid_source_deleted` + stock 0) rather than inventing a second notion of "gone". |

---

## 10. UX

### 10.1 Buyer — product page

```
   ₱1,200
   [ Add to cart ]   [ Make an offer ]
```

`Make an offer` opens a modal on the product page — no navigation away. It shows the seller being
negotiated with (a product may carry many SellerOffers, and the buyer must know **whose** listing
they are negotiating), the quantity, an amount field, the seller's floor if published, and the
proposal's expiry. Where a seller has proposals disabled, the button is absent rather than
presented and then refused.

### 10.2 Buyer — account

`My offers`: pending, countered, accepted, expired, purchased. An accepted row carries a
**Buy now at ₱900** action and a visible countdown; where stock is contested it says plainly that
the first buyer to check out gets it.

### 10.3 Seller Center

`Offers / Price proposals`, with each proposal showing buyer, amount versus the seller's listed
price, quantity, units remaining, how many acceptances already stand against that stock, and
**Accept / Counter / Decline**. Thread view shows the version history. Policy settings live beside
it: enabled, floor, TTLs, and the abuse limits.

*Deployment note:* `apps/vendor` ships `packages/vendor`'s **dist** — a source edit that is not
rebuilt silently never reaches the panel.

---

## 11. Acceptance matrix

To be proven against real sellers and buyers through the real APIs, database-verified, in the style
of Phase 2A. Every assertion below must fail first against an unimplemented or broken build.

**Core price isolation**
1. Buyer A's accepted proposal prices at ₱900 **while** buyer B pays ₱1,200 on the same SellerOffer, simultaneously.
2. The public SellerOffer price row is byte-identical before and after a proposal is accepted.
3. A second seller's price on the same variant is unchanged throughout (the `085caaa3` invariant).
4. Buyer B, with no proposal, cannot obtain the negotiated price by any request they can construct.

**State machine**
5. Accept, decline, withdraw, expire each land in the right terminal state and are irreversible.
6. A counter creates version *n+1*; the original becomes `COUNTERED` and cannot be accepted afterwards.
7. Buyer accepting a superseded version is refused deterministically.
8. At most one live version per thread (partial unique index proven by attempting a second).

**Checkout**
9. An accepted proposal completes a real order at the negotiated price, in an order group, with commission computed on the negotiated amount.
10. The entitlement is single-use: a second checkout attempt does not get the price.
11. An expired entitlement does not price, proven both by engine expiry and by the explicit check.
12. Quantity above the negotiated quantity is refused rather than partially priced.
13. A negotiated line and a normal line from another seller coexist in one cart at their correct prices.

**Inventory**
14. Two buyers with accepted proposals on one unit: the first to complete wins; the second fails cleanly and their proposal becomes `EXPIRED (inventory_unavailable)`.
15. Reservation reconciliation (regression check 19) stays at 0 throughout.

**Authorization**
16. Cross-buyer and cross-seller reads return 404.
17. A seller cannot accept a proposal on another seller's SellerOffer.
18. A client-supplied `price_proposal_id` for a proposal the buyer does not own has no effect.

**Policy and abuse**
19. A proposal below the seller's floor is rejected per policy.
20. `max_open_per_buyer` and cooldown are enforced.
21. Automatic acceptance remains inert while unapproved.

**Regression**
22. Full marketplace regression (currently 25/25) still passes, including checks 19–23.

---

## 12. Rollback strategy

- **Feature flag.** `PRICE_PROPOSALS_ENABLED`, default off. Off means: no buyer entry point, create
  route refuses, and — critically — `set-pricing-context.ts` never adds `price_proposal_id`, so no
  negotiated price can resolve even if rows exist.
- **Additive schema.** New tables only; no column is added to `offer`, `price` or `cart`. Rolling
  back the code leaves the tables inert and orphans nothing.
- **The entitlement is deactivatable in one step.** Setting the per-proposal price lists to
  `status = 'draft'` (or lapsing `ends_at`) instantly stops every negotiated price without touching a
  single public price.
- **No public price is ever mutated**, so there is no price to restore on rollback — the property
  that makes this design safe to withdraw.
- **In-flight accepted proposals.** On disable, honour or void must be an explicit choice; default
  recommendation is to honour already-accepted entitlements until they lapse, and stop new ones.
- **Order history is untouched.** Completed orders record the price actually paid, as any other order.

---

## 13. Open questions — resolved by owner ruling

1. **Inventory** — resolved: Option B, reserve at checkout (Ruling 1).
2. **Automatic acceptance** — resolved: inert in V1 (Ruling 4 / seller configuration).
3. **Seller floor** — resolved: private, and must not leak through timing or response shape (Ruling 2).
4. **P0-2 / P0-3** — resolved: both fixed and regression-proven; see §2.
5. **Quantity > 1** — over-quantity is refused rather than partially priced.

## 13b. Superseded — original questions

1. **Inventory:** confirm Option B (reserve at checkout). A hold-on-acceptance would be a separate, approved change.
2. **Automatic acceptance:** confirmed out of scope until separately approved. The column stays inert.
3. **Is the seller's floor public?** Showing it anchors buyers and reduces spam; hiding it preserves negotiating position. Recommendation: seller's choice, default hidden.
4. **P0-2 / P0-3** must be closed before implementation. Both are small; neither is implemented here because this phase is design-only.
5. **Quantity > 1 against multi-unit stock** — confirm refusal of over-quantity rather than partial pricing.
