# ADR-006 rev 2 — Automated Bargaining & Deal Check

**Status: IMPLEMENTED AND FROZEN as Deal Check V1 — `9b58817c`, 2026-09-04.**
Owner rulings 1-5 are locked and proven as behaviour. This document is the design of record; the
freeze record, invariants and deployment invariant live in `DEAL-CHECK-V1-FREEZE.md`.
Cross-seller fan-out is **not** part of this ADR — see `ADR-007-deal-check-v2.md` (recorded, not started).

Builds on ADR-005 / `75115ee8`. The PriceProposal backend does not change shape: a proposal targets one
SellerOffer, counters are immutable versions, an accepted proposal issues a buyer-specific price-list
entitlement, and checkout re-derives the price server-side.

---

## 0. The product stack — three layers, deliberately separate

| Layer | Owns | Must NOT know |
|---|---|---|
| **SellerOffer** | a seller's listing: their public price, their stock | anything about negotiation |
| **PriceProposal** (`75115ee8`) | the transaction primitive: versions, entitlement, checkout, isolation | who decided, and why |
| **Bargaining Mandate** | the seller's delegated authority, immutable and versioned | any specific buyer |
| **Automated Bargaining Engine** | the decision: accept · counter · decline · escalate | how the answer is worded |
| **Deal Check** | the consumer experience — *"find me a better purchasable price"* | floors, ladders, mandates |

The separation is structural, not descriptive. The engine is a pure function returning a decision; it
performs no writes and composes no sentences. Deal Check composes the consumer outcome and never sees a
mandate. PriceProposal executes and never asks who authorised it. Each layer can be tested, replayed and
replaced on its own — and a future Copilot or retention-offer surface plugs in at the Deal Check seam
without touching pricing.

> **eBay:** ask the seller if they'll take less.
> **uBid:** tell us what you'd pay, and we'll see what deal we can get you right now.

The consumer promise is **check uBid before you buy**. Deal Check is that promise's surface; it is not a
button bolted onto a product page.

---

## 1. Owner rulings — locked

| # | Ruling |
|---|---|
| **1** | **Pause stops new negotiations only.** Entitlements already accepted stay valid until their existing expiry. A seller pausing bargaining never retroactively revokes a buyer's accepted deal. |
| **2** | **No jitter.** The ladder is deterministic. Equivalent buyers get identical prices. Fairness, auditability and reproducibility beat obscuring the ladder. |
| **3** | **uBid speaks as itself.** *"Let's see if uBid can get you a better price."* → *"We checked the seller's terms. We can do ₱23,200."* Never *"the seller countered"* unless a human seller actually did. |
| **4** | **Gross floors approved for V1** — cost basis does not exist. The mandate must be architected so a `NET_MARGIN` policy can be added later **without replacing the engine**. V1 must not claim to protect margin. |
| **5** | **The effective selling price is a CEILING.** Bargaining starts from the lowest price the buyer is already entitled to and may only improve it — never worsen it. |

### Ruling 5 in practice

Public ₱25,000 · Flash Deal ₱22,000 · buyer proposes ₱23,000.

**Wrong:** accept at ₱23,000. That charges the buyer *more* than they could already pay, in response to
them asking for less.

**Right:** `ALREADY_BETTER` → *"Good news — this item is already available for ₱22,000."* The buyer
proceeds at ₱22,000, and no proposal is created.

Consequences that fall out of treating `E` as a ceiling rather than a comparison:

- Every decision is computed against `E` = the lowest price this buyer can already obtain (public price, active promotion, or an entitlement they already hold).
- Floors expressed as a percentage are percentages **of `E`**, so a promotion cannot silently authorise a deeper discount.
- A negotiated price that ends up worse than a later promotion must lose at checkout: **the buyer always pays the better of the two.**

---

## 2. The mandate

Immutable and versioned. Every automated act cites the version and the rule that authorised it.

| Field | Meaning |
|---|---|
| `policy_kind` | **`GROSS_PRICE`** (V1) · `NET_MARGIN` (later, additive) |
| `authority_mode` | `none` · `counter_only` · `accept_and_counter` |
| `floor` | never accept or counter below this |
| `accept_at_or_above` | accept immediately at or above this |
| `counter_policy` · `max_rounds` | the concession ladder and how long it runs |
| `counter_ttl` | how long a counter stands — **minutes**, not hours (§4.3) |
| `entitlement_ttl` | how long an accepted price is purchasable |
| `min_stock_to_bargain` · `max_live_entitlements` | inventory protection |
| `bargain_during_promotion` | bargain while a promotion runs, or stand aside |
| `abuse` | per-buyer open/round/cooldown limits |
| `effective_from` · `superseded_by` | the version chain |

### 2.1 Extensibility without replacing the engine (ruling 4)

The engine never reads `floor` directly. It calls one resolver:

```
floorFor(mandate, context) -> amount in the buyer's currency
   GROSS_PRICE : the seller's configured amount, or a percentage of E
   NET_MARGIN  : (cost + required margin + commission + fees) grossed up   [not implemented]
```

Adding `NET_MARGIN` later means implementing one function and a data path for cost — the ladder,
authority model, audit trail and state machine are untouched. **V1 says "lowest price I'll accept",
never "protect my margin"**, because the data to compute margin does not exist: every
`commission_line` currently has `rate = 0` and `amount = 0`, and `offer` has no cost column.

### 2.2 A threshold is not delegation

Entering a lowest acceptable price configures a **number**. It does not authorise anything. Automated
selling begins only when the seller explicitly grants it:

```
   [ ] Allow uBid to negotiate automatically
```

Unchecked — or never touched — means `authority_mode = none`: the engine never acts, whatever numbers
are stored. There is no default mandate, and uBid never creates one on a seller's behalf.

### 2.3 Mandate versioning — what happens to negotiations in flight

**A negotiation is pinned to the mandate version that opened it.** Editing a mandate creates a new
version that applies to *new* negotiations; it never rewrites one already under way.

If a seller raises their floor above a counter uBid has already made, that outstanding counter is
**honoured until it expires** — uBid said "we can do ₱23,200" under authority the seller had granted,
and ruling 1's principle is that a seller's change of mind does not retroactively cancel a buyer's
deal. The seller's exposure is bounded because `counter_ttl` is minutes, not hours (§4.3).

Pausing behaves identically: in-flight counters stand until they lapse, accepted entitlements stand
until they expire, and no new negotiation starts.

---

## 3. State transitions

PriceProposal's states are unchanged. Automation adds authorship and a short-lived counter.

```
  Deal Check: buyer names a price
            │
            ▼
     [ ENGINE EVALUATES ]  ── pinned to mandate version v
            │
            ├── B ≥ E ........................ ALREADY_BETTER   (no proposal created)
            ├── ACCEPT ....................... proposal ACCEPTED → entitlement → checkout
            ├── COUNTER ...................... new version, authored_by = ubid_agent,
            │                                  expires in counter_ttl
            │                                     ├── buyer accepts → ACCEPTED → entitlement
            │                                     ├── buyer re-offers → ENGINE (round + 1)
            │                                     └── lapses → EXPIRED
            ├── DECLINE ...................... proposal DECLINED (terminal)
            └── ESCALATE ..................... proposal OPEN, awaiting a human seller (ADR-005)
```

Every version records `authored_by ∈ {buyer, seller, ubid_agent}`; agent-authored versions also record
`mandate_version_id`. A seller can always separate the prices they set from the prices uBid set under
their authority — which is what makes the audit trail meaningful rather than decorative.

---

## 4. The decision

Inputs: effective price `E`, buyer amount `B`, quantity `q`, round `r`, mandate `M`, stock, live
entitlements, buyer history. Output: exactly one of `ALREADY_BETTER | ACCEPT | COUNTER(C) | DECLINE |
ESCALATE`.

```
if B ≥ E                                   → ALREADY_BETTER      (ruling 5: E is a ceiling)
if M.authority_mode = none                 → ESCALATE            (manual, ADR-005)
if stock < M.min_stock_to_bargain          → DECLINE | ESCALATE  per mandate
if live_entitlements ≥ M.max_live_entitlements → DECLINE | ESCALATE
if B ≥ floorFor(M, ctx) and B ≥ M.accept_at_or_above
   and M.authority_mode = accept_and_counter → ACCEPT
if B ≥ floorFor(M, ctx)                    → COUNTER(C)
otherwise                                  → COUNTER(C) if M.counter_low_offers else DECLINE
```

### 4.1 The ladder (ruling 2 — deterministic)

```
C(r) = quantise( A + (E − A) × decay(r) )        decay = [0.60, 0.30, 0.00]
```

**`C` is a function of `(E, r, M)` and never of `B`.** A counter computed from the buyer's bid returns a
function of their input, and a handful of probes triangulate the floor. Buyer-independent counters mean
two buyers offering ₱21,000 and ₱22,900 receive the *same* counter in the same round: probing reveals
the ladder — identical for everyone, and only an upper bound on the floor.

The ladder converges to `A` by the final round, so a negotiation always ends somewhere the seller has
already said yes to. Counters snap to a coarse grid derived from `E`.

### 4.2 Residual leak, stated plainly

The accept/decline boundary remains a one-bit oracle per attempt. It cannot be removed while offering
instant automated acceptance — only made expensive (§6). Recording this honestly is part of the design;
a seller enabling automated selling deserves to know the shape of the exposure.

### 4.3 Why a counter expires in minutes

`counter_ttl` is short by design. It bounds three things at once: the seller's exposure to a mandate
they have since changed (§2.3), how long stock is informally spoken for, and how long a probe's result
stays useful. Recommended default **30 minutes**, against `entitlement_ttl` measured in hours.

---

## 5. Concurrent negotiations

Because the ladder is deterministic and buyer-independent, simultaneous buyers are treated identically —
same round, same counter, no auction dynamics and nothing to game by timing.

Acceptance still does **not** reserve stock (ADR-005 ruling). Automation makes over-acceptance easy, so
the mandate bounds it:

- `max_live_entitlements` caps how many accepted prices may stand against one listing at once. Beyond it: decline or escalate per mandate.
- `min_stock_to_bargain` stops bargaining down to the last units.
- Beyond those caps the ADR-005 behaviour already holds and is proven: first to check out wins, the loser fails cleanly with *"Accepted — item sold out"*, and is **never rerouted to another seller**.

One live negotiation per buyer per listing. A second attempt while one is open returns the existing
negotiation rather than starting a parallel one.

---

## 6. Abuse and rate limits

| Limit | Default | Purpose |
|---|---|---|
| Rounds per negotiation | 3 | bounds probing and keeps the experience short |
| Live negotiations per buyer per listing | 1 | no parallel ladders |
| Cooldown after a negotiation closes | 60 min | within it, a repeat **replays the same ladder** rather than re-evaluating |
| Negotiations per buyer per day | 10 | marketplace-wide |
| Per-device / per-IP velocity | flagged | cross-account probing is an abuse signal, not a pricing problem |
| Listing-level anomaly | flagged | a spike of negotiations on one listing alerts; it never moves the price |

Response-shape discipline: `DECLINE` and `ESCALATE` are indistinguishable to the buyer in body **and**
timing, and the decision path performs the same work whatever the outcome.

---

## 7. Buyer experience — Deal Check

Buy Now stays dominant. Deal Check is the secondary action and never blocks ordinary checkout.

```
   ₱25,256

   [ Buy now ]

   Try a better price
   Let's see if uBid can get you a better price.
```

The buyer enters one number and gets one of four consumer outcomes — worded as uBid, never as the
seller (ruling 3):

| Outcome | Buyer sees | Underneath |
|---|---|---|
| **DEAL** | "Deal. You got it for ₱22,500." | proposal ACCEPTED, entitlement issued |
| **COUNTER** | "We checked the seller's terms. We can do ₱23,200." | agent-authored version, expires in minutes |
| **ALREADY BETTER** | "Good news — it's already available for ₱22,000." | no proposal created; buyer proceeds at `E` |
| **NO DEAL** | "We couldn't get that price. You can still buy it for ₱25,000." | DECLINED — and never punitive |

The buyer never sees the floor, the thresholds, the ladder, the number of rounds as a policy value, or
any likelihood of acceptance. A counter shows its countdown, with **Accept** and **Try another amount**
(until rounds run out) alongside **Buy now**, which stays available throughout.

---

## 8. Seller experience

A merchant should never meet the word "ladder". The panel reads:

```
   Let uBid negotiate for you

   Public price            ₱25,000
   Lowest price I'll accept ₱22,500

   uBid can automatically:
     ✓ Decline offers that are too low
     ✓ Counter within my limits
     ✓ Accept qualifying offers
     ✓ Never sell below my limit

   [ ] Allow uBid to negotiate automatically        ← the authority grant
   [ Pause negotiation ]
```

Two supporting surfaces:

- **Preview before enabling** — *"An offer of ₱21,000 would be countered at ₱23,200. An offer of ₱23,500 would be accepted."* The seller sees their own policy played back in concrete money before they grant authority.
- **"What uBid did for you"** — offers received, counters made, deals closed, revenue, average discount against list, each traceable to a mandate version.

Advanced controls (rounds, TTLs, promotion interaction, entitlement caps) exist in the mandate and stay
out of the default surface.

---

## 9. Audit evidence

Every automated act writes an append-only `DecisionRecord`:

| Field | |
|---|---|
| inputs | `E`, `B`, quantity, round, stock, live entitlements |
| authority | `mandate_version_id` + the rule that authorised the outcome |
| decision | `ALREADY_BETTER · ACCEPT · COUNTER · DECLINE · ESCALATE` |
| result | the proposal version created, if any |
| when | server timestamp |

Two properties follow, and both are the reason the engine is a pure function:

- **Replayable** — any past decision re-runs from its record and must reproduce exactly. That is how a dispute is settled.
- **Attributable** — *"uBid accepted ₱23,200 under mandate v3, rule `accept_at_or_above`, on 4 Sep"* — never "the system decided".

---

## 10. What must change in the existing implementation

From the code as it stands at `75115ee8`:

| # | Change | Why |
|---|---|---|
| 1 | compare against the **effective** price, not `offer.base_amount` | ruling 5: `E` is the ceiling, and it must include active promotions |
| 2 | `B ≥ base` currently returns a 400 error | it must become the friendly `ALREADY_BETTER` outcome, with no proposal created |
| 3 | below-floor is a hard 400 inside `createProposal` | the decision belongs to the engine, which may counter instead |
| 4 | add `authored_by` + `mandate_version_id` | `proposed_by` cannot distinguish a seller from uBid acting for them |
| 5 | policy row is mutable in place | mandates must be immutable and versioned, and negotiations pinned to a version |
| 6 | `auto_accept_at_or_above` is inert | activation requires the explicit authority grant, not a stored number |
| 7 | no `max_rounds`, no `counter_ttl` | unbounded counters are a UX, exposure and probing problem |
| 8 | no cap on concurrent entitlements | automation can accept many buyers against one unit |
| 9 | no `policy_kind` | ruling 4: `NET_MARGIN` must be addable without replacing the engine |
| 10 | decisions must be idempotent per (proposal version, mandate version) | a retried request must not produce a second counter |
| 11 | extend expiry sweeps to lapse counters | negotiations abandoned mid-ladder must close |

Unchanged, and deliberately so: the entitlement mechanism, the pricing-context verification, the
checkout availability guard, and cross-seller isolation. All four are already proven.

---

## 11. Acceptance matrix

**Authority**
1. `authority_mode = none` never produces an automated act, whatever numbers are stored.
2. Storing a floor without the grant activates nothing.
3. Revoking or pausing stops new negotiations; outstanding counters and entitlements survive to their own expiry.
4. A negotiation is pinned to its mandate version; editing the mandate mid-negotiation does not change its ladder.

**The ceiling (ruling 5)**
5. Buyer offers above a live promotion → `ALREADY_BETTER`, no proposal, buyer proceeds at the promotional price.
6. A promotion starting after an entitlement is issued and beating it → the buyer pays the promotional price.
7. Percentage floors are computed against `E`, so a promotion never authorises a deeper discount.

**The ladder (ruling 2)**
8. Two buyers offering different amounts in the same round receive an identical counter.
9. Repeating the same negotiation inside the cooldown replays the same ladder.
10. No automated act is ever below the floor — proven by exhaustive search over the ladder.
11. `max_rounds` enforced; the final counter lands at the accept threshold.

**Consumer outcomes**
12. Each of DEAL / COUNTER / ALREADY BETTER / NO DEAL renders its stated copy, and none names the seller as the actor.
13. No response exposes floor, threshold, ladder or rounds remaining as policy.
14. `DECLINE` and `ESCALATE` are indistinguishable in body and timing.

**Inventory & concurrency**
15. `max_live_entitlements` caps concurrent accepted prices on one listing.
16. Two accepted buyers on a final unit: first to check out wins, loser fails cleanly, never rerouted.

**Audit**
17. Every automated act cites a mandate version and replays to the same decision.

**Regression**
18. All ADR-005 invariants hold; price-proposal, marketplace regression and Shopify Phase 2A stay green.

---

## 12. Rollback

`BARGAINING_ENGINE_ENABLED` off, or every mandate in `none`, returns the system exactly to the proven
ADR-005 behaviour: manual proposals, seller decides. No public price is ever mutated by any of this, so
there is nothing to restore. Entitlements already issued remain valid and single-use, per ruling 1.

---

## 13. Deferred, with reasons

- **`NET_MARGIN` floors** — needs seller cost data and configured commission rules. Architected for, not built.
- **Deal Check across sellers** — the promise "uBid finds you a better deal" eventually implies asking *several* sellers' mandates for the same canonical product and presenting the best. The Deal Check seam is designed for it, but it is not in this scope: fanning one buyer action out into N negotiations has fairness, abuse and seller-relations consequences that deserve their own ruling. V1 Deal Check negotiates the listing the buyer is looking at.
- **Advanced seller policy UI** — rounds, TTLs, caps stay in the mandate and out of the merchant's way until there is evidence a merchant wants them.
