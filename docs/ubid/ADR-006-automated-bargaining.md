# ADR-006 — Automated Bargaining (Delegated Authority over PriceProposal)

**Status: DESIGN ONLY. Nothing here is implemented.** Stops for owner approval before any code.

Builds on ADR-005. The PriceProposal backend (`75115ee8`) is the execution primitive and does not
change shape here: a proposal still targets one SellerOffer, counters are still immutable versions,
and an accepted proposal still issues a buyer-specific price-list entitlement.

What changes is **who decides**. Today a human seller decides. This design lets uBid decide —
*only* inside authority a seller has explicitly delegated.

---

## 0. The product position this serves

> **eBay:** ask the seller if they'll take less.
> **uBid:** tell us what you'd pay, and we'll see what deal we can get you right now.

The consumer outcome is **"check uBid before you buy"**. That only works if an answer arrives in
seconds, with no seller online. A seller-inbox workflow cannot deliver it, so the inbox is **not**
the primary experience — it is the fallback when no authority has been delegated.

Two things follow, and they constrain everything below:

1. **Buy Now is never obstructed.** Bargaining is strictly secondary on the page and in the code
   path. If the engine is slow, misconfigured or switched off, the product page still sells.
2. **uBid never invents seller authority.** Every automated accept or counter must be traceable to
   an explicit, versioned mandate the seller created. Outside it: decline, counter within bounds, or
   escalate — never improvise.

---

## 1. Architecture

```
   Buyer names a price
            │
            ▼
   ┌────────────────────┐     reads (never writes)
   │ Bargaining Engine  │ ─────────────────────────►  BargainingMandate (versioned, immutable)
   │  pure decision fn  │ ─────────────────────────►  effective price · stock · buyer history
   └─────────┬──────────┘
             │ ACCEPT │ COUNTER │ DECLINE │ ESCALATE
             ▼
   ┌────────────────────────────────────────────┐
   │ PriceProposal  (ADR-005, unchanged shape)  │
   │  accept() → price-list entitlement         │
   │  counter() → new immutable version         │
   └────────────────────────────────────────────┘
             │
             ▼
   DecisionRecord (append-only): inputs, mandate version, rule that authorised it
```

The engine is a **pure function of explicit inputs**. It performs no writes of its own: it returns a
decision, and the existing PriceProposal service performs the state transition. That separation is
what makes it testable, replayable and auditable — the same inputs must always yield the same
decision, and the record says which rule authorised it.

It runs **synchronously inside the buyer's request**. It is arithmetic plus a few indexed reads;
there is no queue, no worker, no new infrastructure. Target: well under a second, because the
product promise is an instant answer.

---

## 2. The mandate — how authority is delegated

A mandate is **not a settings row that gets edited in place**. It is an immutable, versioned grant.
Every automated act cites the exact version that authorised it, so "why did uBid sell my item at
₱23,200?" always has an exact answer.

| Field | Meaning |
|---|---|
| `authority_mode` | `none` · `counter_only` · `accept_and_counter` |
| `floor` | the price below which uBid may never accept or counter |
| `accept_at_or_above` | uBid may accept immediately at or above this |
| `counter_policy` | the concession ladder (§4) |
| `max_rounds` | how many counters one negotiation may run |
| `proposal_ttl` / `entitlement_ttl` | how long an offer stands, how long an accepted price is purchasable |
| `min_stock_to_bargain` | do not bargain down to the last units |
| `max_live_entitlements` | how many accepted prices may stand at once against this listing |
| `max_qty_per_proposal` | per-negotiation quantity cap |
| `bargain_during_promotion` | whether to bargain while a Flash Deal is running |
| `abuse` | per-buyer open/round/cooldown limits |
| `effective_from` / `superseded_by` | version chain |

**Invariants, enforced at mandate creation, not at decision time:**

- `floor ≤ accept_at_or_above ≤ effective price` — a mandate that cannot be satisfied is rejected up front.
- `authority_mode = none` means the engine never acts, whatever the other numbers say.
- Setting a threshold is **not** delegation. Automatic acceptance requires `accept_and_counter` **and**
  an explicit acknowledgement by the seller. ADR-005 deliberately left `auto_accept_at_or_above`
  inert; it stays inert until a mandate turns it on.
- Mandates are **never** created by uBid on a seller's behalf, and no default mandate exists. A seller
  who has configured nothing is in `none`, and their listings behave exactly as they do today.

**Kill switch.** A seller can pause bargaining instantly; the engine stops acting on the next
request. ⚖️ *Owner ruling needed:* on pause, entitlements already issued should be **honoured** until
they lapse (recommended — the buyer was told the price was theirs), rather than voided.

---

## 3. State machine

PriceProposal's states are unchanged. Automation adds **authorship**, not new lifecycle:

```
  buyer proposes ──► [ENGINE EVALUATES] ──┬─► ACCEPTED      (entitlement issued, no seller online)
                                          ├─► COUNTERED  ──► new version, authored_by = ubid_agent
                                          │                     │
                                          │                     └─► buyer accepts ──► ACCEPTED
                                          │                     └─► buyer counters ──► [ENGINE EVALUATES] (round+1)
                                          ├─► DECLINED      (generic message)
                                          └─► ESCALATED  ──► OPEN, awaiting the seller (ADR-005 manual path)
```

Every version records `authored_by ∈ {buyer, seller, ubid_agent}` and, for `ubid_agent`, the
`mandate_version_id`. A seller must always be able to see which prices *they* set and which uBid set
under their authority.

`ESCALATED` is the honest outcome when a buyer's offer is outside delegated authority but the
mandate says "ask me". It is the bridge back to the ADR-005 seller queue, which therefore remains —
as a fallback, not the main workflow.

---

## 4. The decision function

Inputs: effective price `E`, buyer amount `B`, quantity `q`, round `r`, mandate `M`, available
stock, live entitlements, buyer history. Output: one of `ACCEPT | COUNTER(C) | DECLINE | ESCALATE`.

```
if B ≥ E                      → "You can buy it now for E"     (never take more than the going price)
if M.authority_mode = none    → ESCALATE                        (manual, ADR-005)
if stock < M.min_stock_to_bargain            → DECLINE / ESCALATE per mandate
if live_entitlements ≥ M.max_live_entitlements → DECLINE / ESCALATE per mandate
if B ≥ M.accept_at_or_above and mode = accept_and_counter → ACCEPT
if B ≥ M.floor                → COUNTER(C)
else                          → COUNTER(C) if M.counter_low_offers else DECLINE
```

### 4.1 The concession ladder — and why the counter must not depend on the buyer's number

Naive designs compute the counter from the buyer's offer (meet-in-the-middle). That is an
information leak: every probe returns a function of the buyer's input, and a few probes triangulate
the floor.

**The counter is a function of `(E, round, mandate)` only — never of `B`.**

```
C(r) = quantise( A + (E − A) × decay(r) )      decay = [0.60, 0.30, 0.00]
```

So the ladder for a listing is fixed: round 1 lands between the public price and the accept
threshold, and the final round lands *at* the threshold. A buyer offering ₱21,000 and a buyer
offering ₱22,900 receive the **same** counter in the same round. Probing reveals the ladder — which
is the same for everyone and reveals only an *upper* bound on the floor — not the floor itself.

`quantise` snaps counters to a coarse grid derived from `E` (e.g. 1% steps), so the ladder cannot be
read as a precise arithmetic function of hidden constants.

**Worked example** (public ₱25,000; floor and threshold private):

| Buyer offers | Engine | Buyer sees |
|---|---|---|
| ₱15,000 | below floor | "That's too low. Try a higher amount." |
| ₱21,000 | above floor, below threshold | "We can do **₱23,200**." |
| ₱23,500 | at or above threshold | "Done — ₱23,500 is yours." |

### 4.2 Residual leak, stated plainly

The accept/decline boundary is still an oracle: each attempt reveals one bit about the threshold.
This cannot be eliminated while offering instant automated acceptance; it can only be made
expensive. Controls: `max_rounds` per negotiation (default 3), open-negotiation and cooldown limits
per buyer per listing, and **replay** — a repeat negotiation inside the cooldown window returns the
same ladder rather than re-evaluating. Cross-account probing is an abuse signal, not a pricing
problem, and is handled as such (§6).

⚖️ *Owner ruling needed:* whether counters may carry small per-buyer jitter. Jitter slows collusive
probing but breaks "same offer, same answer" fairness. **Recommendation: no jitter** — fairness is
worth more than the marginal leak, and rate limits already bound the attack.

---

## 5. Interaction with promotions and Flash Deals

The substrate proven in `2e6adfa6` already lets a base price, a negotiated price and a promotional
price coexist in one PriceSet. Bargaining adds policy questions on top:

- **The floor is evaluated against the effective price `E`, never the public price.** During a Flash
  Deal, `E` is the promo price; a floor expressed as "90% of list" must not silently authorise a
  deeper discount than the seller intended.
- **Never negotiate above the going price.** If the buyer's offer is at or above `E`, the answer is
  "you can buy it now for `E`" — not an acceptance. Accepting ₱21,000 while a Flash Deal offers
  ₱20,000 would overcharge a buyer who asked for a *better* price.
- **The buyer always gets the better of the two.** If a Flash Deal starts after an entitlement is
  issued and beats it, checkout must charge the promo price. This needs an explicit rule and a test;
  two active price lists on one PriceSet is exactly the coexistence case that has produced defects
  before.
- `bargain_during_promotion` lets a seller switch bargaining off while a promotion runs.

---

## 6. Abuse and fairness controls

| Vector | Control |
|---|---|
| Floor discovery by bisection | counters independent of `B`; quantised ladder; `max_rounds`; cooldown; replay inside the window |
| Many accounts probing one listing | per-account **and** per-device/IP limits; velocity anomaly flags the listing, not the price |
| Negotiation spam | ADR-005's `max_open_per_buyer` and cooldown, already implemented and proven |
| Entitlement hoarding | `max_live_entitlements` per listing; entitlements are time-boxed and single-use |
| Response-shape leakage | DECLINE and ESCALATE are **indistinguishable** to the buyer in body and timing |
| Timing leakage | the decision path performs the same work whatever the outcome |
| Cross-tenant | unchanged from ADR-005: proposals are per-SellerOffer, cross reads 404 |

---

## 7. Auditability

Every automated act writes an append-only `DecisionRecord`: the inputs (`E`, `B`, `q`, `r`, stock,
live entitlements), the mandate version, the rule that authorised the outcome, the decision, and the
resulting proposal version. Two properties follow:

- **Replayable.** The engine being pure means any past decision can be re-run from its record and
  must produce the same output. That is how a dispute is settled.
- **Attributable.** A seller can be shown "uBid accepted ₱23,200 under mandate v3, rule
  `accept_at_or_above`, on 4 Sep" — never "the system decided".

The seller-facing report is *"what uBid did for you"*: offers received, counters made, deals closed,
revenue, and the average discount against list.

---

## 8. Buyer experience

```
   ₱25,256

   [ Buy now ]                     ← primary, never obstructed

   Try a better price
   See if uBid can get you a better deal.
```

The modal asks for one number and answers immediately: **accepted**, **countered** (with the amount
and a countdown), or **too low**. An accepted or countered-and-accepted price becomes the same
private entitlement proven in ADR-005, and the buyer proceeds to normal checkout.

The buyer never sees: the floor, the thresholds, the ladder, the mandate, or the number of rounds
remaining as a policy value.

⚖️ *Owner ruling needed — disclosure.* The buyer should not be led to believe a person is bargaining.
Recommended framing is uBid acting openly on the seller's terms — *"We checked the seller's terms
and we can do ₱23,200"* — rather than *"the seller says…"*, which would be untrue when no human was
involved.

---

## 9. What must change in the existing implementation

Concrete, from the code as it stands at `75115ee8`:

| # | Change | Why |
|---|---|---|
| 1 | `createProposal` compares the buyer's amount against `offer.base_amount` (base price, `price_list_id IS NULL`) — must use the **effective** price including active promotions | otherwise, during a Flash Deal, uBid would accept an offer *above* the price the buyer could simply pay |
| 2 | Below-floor is a hard `400 "too low"` inside `createProposal` | the decision belongs to the engine, which may counter instead; the route must be able to return a counter |
| 3 | `proposed_by ∈ {buyer, seller}` | needs `authored_by ∈ {buyer, seller, ubid_agent}` plus `mandate_version_id` for attribution |
| 4 | `ubid_price_proposal_policy` is mutable in place | mandates must be immutable and versioned, or no automated act can cite its authority |
| 5 | `auto_accept_at_or_above` exists and is inert | activation must require `authority_mode` **and** explicit seller acknowledgement — not merely a number being present |
| 6 | no `max_rounds` | unbounded counters are both a UX and a probing problem |
| 7 | no cap on concurrent accepted entitlements per listing | automation can accept many buyers against one unit; `max_live_entitlements` is needed |
| 8 | **no cost data, and commission is currently 0%** — verified: `commission_line.rate = 0` and `amount = 0` on every line, and `offer` has no cost column | net-margin floors are **not computable today**. V1 floors must be **gross**; net floors need seller cost input and configured commission rules first |
| 9 | decisions must be idempotent per (proposal version, mandate version) | a retried request must not produce a second counter |
| 10 | `expireDue` covers proposals and entitlements | extend to close negotiations abandoned mid-ladder |

Nothing in the entitlement mechanism, the pricing-context verification, the availability check or
the cross-seller isolation needs to change. That is the point of having proven them first.

---

## 10. Acceptance matrix (for the eventual build)

1. A mandate in `none` never produces an automated act.
2. An offer at or above the threshold is accepted with no seller online, and issues a valid entitlement.
3. An offer between floor and threshold is countered at the ladder value for that round.
4. Two buyers offering different amounts in the same round receive the **same** counter.
5. An offer below the floor is declined, and the message is identical whatever the floor is.
6. DECLINE and ESCALATE are indistinguishable in response body and timing.
7. `max_rounds` is enforced; the final counter lands at the threshold, never below the floor.
8. No automated act is ever below the floor — proven by exhaustive search over the ladder.
9. An offer at or above the effective price returns "buy it now", never an acceptance.
10. During a Flash Deal, the floor is evaluated against the promo price, and the buyer pays the better of promo and negotiated.
11. `max_live_entitlements` caps concurrent accepted prices on one listing.
12. Every automated act cites a mandate version, and replaying the record reproduces the decision exactly.
13. Pausing the mandate stops new acts immediately; existing entitlements behave per the owner's ruling.
14. All ADR-005 invariants still hold, and the three suites stay green.

---

## 11. Rollback

The engine is additive and switchable: `BARGAINING_ENGINE_ENABLED` off, or every mandate in `none`,
returns the system exactly to the proven ADR-005 behaviour — manual proposals, seller decides. No
public price is ever mutated by any of this, so there is nothing to restore. Entitlements already
issued remain valid and single-use.

---

## 12. Rulings requested

1. **Pause semantics** — honour outstanding entitlements (recommended) or void them.
2. **Counter jitter** — none (recommended, for fairness) or per-buyer jitter to slow collusive probing.
3. **Disclosure wording** — confirm uBid speaks as itself acting on the seller's terms, not as the seller.
4. **Floors are gross in V1** — confirm, given commission is currently 0% and no cost data exists.
5. **Flash Deal precedence** — confirm the buyer always pays the better of promotional and negotiated.
