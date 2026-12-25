# ADR-013 · Flash Deals — time-boxed seller prices over an existing read layer

- **Status** DESIGN ONLY. No owner rulings. No code, no schema, no credentials.
  This document exists to satisfy **amendment rule 3**
  (`docs/ubid/UBID-MASTER-ROADMAP.md:1538`): C-9 is one of the two items whose
  status is `DESIGNED (UNVERIFIED — design not in this repository)`, and it
  cannot be promoted or scheduled until the design is *in* the repository.
- **Date** 2026-12-25
- **Supersedes nothing.** Reconstructed from repository and live-database
  evidence, **not recovered** from the previous session's memory. The earlier
  design is not in this tree and is not retrievable; nothing below is presented
  as a recovery of it. Where memory and evidence would disagree, this document
  follows evidence.
- **Builds on** C-14 (`apps/api/src/lib/ubid-merchandising/index.ts`, BUILT) and
  C-12 (`ops/migrations/2026-09-04-ubid-price-history.sql`, RUNNING). Those two
  are the read half and the proof half. **This ADR designs only what is left.**
- **Lane rule** Payments stay parked. Nothing here touches
  `apps/api/src/lib/ubid-shipping/` or `apps/api/src/api/vendor/shipping/`.

---

## 1. What was actually audited

Read-only, against the committed tree and the live database (`DATABASE_URL` in
`apps/api/.env`, **SELECT only — nothing was written**). Every claim carries its
evidence.

### 1.1 🔑 What already exists — REUSE, do not rebuild

| Capability | Where | State |
|---|---|---|
| Public effective price, window-aware, **point-in-time** | `apps/api/src/lib/ubid-merchandising/index.ts:51` | ✅ BUILT |
| was/now/−% display pair | `.../ubid-merchandising/index.ts:132` | ✅ BUILT |
| Expired-but-active detector | `.../ubid-merchandising/index.ts:188` | ✅ BUILT |
| Structural sweeper (`active` → `draft`) | `.../ubid-merchandising/index.ts:208` | ✅ BUILT |
| Discount substantiation from recorded history | `apps/api/src/lib/ubid-price-history/index.ts:131` | ✅ BUILT |
| Price capture (DB trigger, all write paths) | `ops/migrations/2026-09-04-ubid-price-history.sql:142`–`150` | ✅ RUNNING |
| History immutability (no UPDATE, no DELETE) | `.../2026-09-04-ubid-price-history.sql:66`, `:70` | ✅ RUNNING |
| Seller-scoped price-list CRUD | `packages/core/src/api/vendor/price-lists/route.ts:33` | ✅ exists |
| Seller ownership of a price list | `packages/core/src/links/price-list-seller-link.ts`; `.../price-lists/helpers.ts:9` | ✅ exists |
| Seller-scoped list filter | `.../price-lists/middlewares.ts:27` | ✅ exists |
| Price rows on a list, batched | `.../price-lists/middlewares.ts:154`; `[id]/prices/route.ts` | ✅ exists |
| Create-list workflow + seller link | `packages/core/src/workflows/price-list/workflows/create-seller-price-lists.ts:16`; `steps/link-seller-price-list.ts:47` | ✅ exists |
| `rules:{offer_id}` price scoping | `ops/migrations/2026-09-02-php-offer-price-rules.sql:14`–`24` | ✅ exists |
| Buyer merchandising surface precedent | `apps/api/src/api/store/ubid/highlights` (C-11 `/best-deals`) | ✅ exists |
| Scheduled-sweep precedent | `apps/api/src/jobs/ubid-payment-sweep.ts` (`schedule: "*/5 * * * *"`) | ✅ exists |
| Buyer page, honest placeholder | `apps/storefront/src/app/[locale]/(main)/flash-deals/page.tsx` | ✅ exists |
| Home-page module, drawn examples only | `apps/storefront/src/components/ubid/FlashDealsPreview/FlashDealsPreview.tsx` | ✅ exists |

**Conclusion: C-9 needs no pricing model, no discount mathematics, no history
recorder and no price resolver of its own.** All four exist and are proven.
C-9 is now **a seller-facing write path plus a buyer-facing surface over an
existing read layer**, plus the scheduling of a sweeper that is already written.

### 1.2 🔑 The structural fact this lane depends on

`effectivePriceFor` already answers the whole public pricing question, and it
answers it **at an instant**, not only now (`index.ts:51-56`, `at` parameter).
That is not a convenience: a point-in-time read is what makes a "was" claim
*checkable* rather than *asserted*, and it is the same property the money core
relies on. Everything a flash deal needs to say is derivable from it:

```
flash price now      = effectivePriceFor(offer, cur)            source = PROMOTION
what it would be     = effectivePriceFor(offer, cur, after_end)  source = BASE
what to display      = displayPriceFor(offer, cur)               was/now/−%
```

A flash deal is therefore **not a new price concept**. It is a `price_list` with
a window, carrying `price` rows scoped by a `rules:{offer_id}` rule — exactly
the shape `effectivePriceFor` already resolves (`index.ts:72-91`), and exactly
the shape the PHP migration already proves is how one seller's price is
distinguished from another's on a shared variant
(`ops/migrations/2026-09-02-php-offer-price-rules.sql:8-13`).

### 1.3 🚨 What the audit found broken — all credential-free to fix

**🚨🚨 D-1 · The read layer has no production caller.** `grep` for
`effectivePriceFor`, `displayPriceFor`, `expiredButActiveLists` and
`sweepExpiredPriceLists` across `apps/api/src` and `packages/` returns **only
its own test file** (`apps/api/src/lib/ubid-merchandising/__tests__/merchandising-db.unit.spec.ts`).
C-14 is built, proven and **wired to nothing**. No store route calls it, no
storefront component consumes it, and no job runs the sweeper. This is the
single largest piece of C-9 and it is pure wiring.

**🚨🚨 D-2 · The sweeper is written but never scheduled.**
`sweepExpiredPriceLists` (`index.ts:208`) exists; `apps/api/src/jobs/` contains
`ubid-payment-sweep.ts` and `price-proposal-consume.ts` and **no merchandising
job**. Until it is scheduled, the demotion that closes a window structurally
never happens — only the per-read window filter protects a buyer, and only on
reads that go through C-14.

**🚨 D-3 · The structural defect is confirmed, and confirmed as not-yet-live.**
Live DB, 2026-12-25:

```
price_list:        8 rows · 8 soft-deleted · 0 live
  of which status='active' with ends_at in the past:  6   (all soft-deleted)
price_list_rule:   0 rows
price rows on any live list (price_list_id NOT NULL, deleted_at IS NULL):  0
ubid_price_proposal:  0 rows
```

All eight are `FLASH*`/`probe`/`ok*` test artifacts from 2026-09-02. So the
earlier claim of six live expired-but-active lists is **corrected**, exactly as
C-14 already records (`index.ts:43-49`): the defect is **structural, not live**.
Nothing in the system demotes a sale list when its window closes, therefore
**`status` alone is not safe for any read to trust** — and `status='active'`
means "a seller published this once", not "this is in force now". Every read
this ADR adds must go through `effectivePriceFor`, never through `status`.

**🚨 D-4 · No discount in this catalogue is substantiable today, and that is
correct.** `ubid_price_history` holds **3,454 rows, all `change_type =
BASELINE`, every one observed `2026-09-04`** — one per live price, and not a
single `CREATED`/`UPDATED`/`DELETED` row since. Consequence, from the code:
`substantiateDiscount` with the default 30-day window
(`ubid-merchandising/index.ts:163`) finds no history row inside the window at
all and refuses (`ubid-price-history/index.ts:143-147`); widen the window and
the BASELINE guard refuses it instead (`:157-168`). **Today `displayPriceFor`
can attach a `was_minor` to nothing in the catalogue.** That is the guard
working, not a gap: the first real flash deal is also the first event that can
ever produce an honest "was".

---

## 2. The mechanic — do not invent one

**⚖️ Decision — a flash deal IS a seller-owned `price_list`.** Specifically:

```
price_list
  title / description      seller-authored
  type                     'sale'
  status                   'active' when published, 'draft' otherwise
  starts_at / ends_at      THE WINDOW — both required for a flash deal
  price_list_rule          NONE  ← load-bearing, see below
    └─ price (one per variant, per currency)
         price_rule { attribute: 'offer_id', value: <the seller's offer> }
  price_list_seller link   ownership (packages/core/src/links/price-list-seller-link.ts)
```

**🔑 A flash deal must carry ZERO `price_list_rule` rows.** `effectivePriceFor`
refuses any list that carries one (`index.ts:86-87`), and the bargain module
applies the identical filter (`apps/api/src/lib/ubid-bargain/pricing.ts:49-50`).
A rule-carrying list is scoped to *somebody* — a negotiated entitlement
(`entitlement_price_list_id`, `ubid-bargain/pricing.ts:58`), a customer group —
and a price belonging to one buyer must never reach a public surface. A flash
deal is the opposite: public by definition. **So the presence of a
`price_list_rule` is the machine-checkable difference between a flash deal and
an entitlement, and it must stay that way.** This is why the write path below
refuses `rules` outright rather than passing it through.

**🔑 Scope is the offer, never the product.** The `offer_id` price rule carries
this already, and the live storefront copy already promises it: *"The deal
belongs to one seller's offer, never to the whole product"*
(`apps/storefront/src/app/[locale]/(main)/flash-deals/page.tsx:14`). On a shared
variant this is not cosmetic — the PHP migration exists precisely because,
without an `offer_id` rule, "the resolver could not tell one seller's price from
another's and returned the cheapest"
(`ops/migrations/2026-09-02-php-offer-price-rules.sql:10-11`).

**⛔ Not a new table.** Any `ubid_flash_deal` table would be a second source of
truth for a price, and C-12's recorder is a trigger on `price`
(`.../2026-09-04-ubid-price-history.sql:142-150`) — a price written anywhere
else would be invisible to history and therefore unsubstantiable forever.

---

## 3. The seller's write path — what C-9 actually builds

Mercur's seller price-list API already exists and is already seller-scoped
(§1.1). It is, however, **generic**: `VendorCreatePriceList`
(`packages/core/src/api/vendor/price-lists/validators.ts:67`) makes `starts_at`
and `ends_at` *nullish* (`:70-71`), `status` optional (`:72`), accepts `rules`
(`:74`), and `VendorCreatePriceListPrice` (`:36`) takes any `amount` with no
reference to the offer's base price at all.

**⚖️ Decision — a thin, opinionated vendor surface over the generic one, not a
replacement for it.** `POST /vendor/flash-deals` composes
`createSellerPriceListsWorkflow`
(`packages/core/src/workflows/price-list/workflows/create-seller-price-lists.ts:16`)
— which already creates the list *and* links it to the seller
(`steps/link-seller-price-list.ts:47`) — and then applies the refusals the
generic route cannot. Nothing in `packages/core` is modified; the existing
routes keep working for ordinary price lists.

### 3.1 What the write path must refuse

| # | Refusal | Why, with evidence |
|---|---|---|
| 1 | **Dearer than base price** | `effectivePriceFor` would silently return `BASE` and the "deal" would price nothing (`index.ts:95`). A survived mutant in C-14's first pass was exactly *a dearer deal winning* — refuse at write time so a seller is told, instead of publishing a deal that does nothing. Compare against `effectivePriceFor(offer, cur)` at `starts_at`, **not** against a client-supplied figure. |
| 2 | **Equal to base price** | A 0% deal with a countdown is a promise with no content. |
| 3 | **A window in the past** | `ends_at <= now()` can never price anything (`index.ts:81-82`) and would be born into the D-3 defect class — instantly sweepable. |
| 4 | **A missing or open-ended window** | Both `starts_at` and `ends_at` **required**, and `ends_at > starts_at`. The generic validator permits null (`validators.ts:70-71`); a flash deal with no end is not a flash deal, and `price_list_ends_at: null` would give the buyer surface no countdown to render. |
| 5 | **A draft list presented as live** | C-14 refuses `status <> 'active'` (`index.ts:80`) — the *other* survived mutant was a draft list pricing. Publishing is an explicit act; a flash deal is not live because it was saved. |
| 6 | **Cross-currency** | Every price row's `currency_code` must match the offer's base price in that currency. `effectivePriceFor` is strictly per-currency (`index.ts:65`, `:79`) and C-14 has a test that `eur` and `php` do not bleed. A deal priced in a currency with no base price is unanchored and §7 makes it worse. |
| 7 | **An offer the caller does not own** | F-39's defect class. `ensureSellerMiddleware` proves *identity*; it does not prove the `offer_id` in a price rule belongs to the caller. Check the offer against Mercur's own `offer` relation **in SQL** before any write — the F-39 fix's pattern. |
| 8 | **`rules` on the list** | §2: a `price_list_rule` makes it an entitlement, which `effectivePriceFor` will not surface (`index.ts:86-87`). Refuse the field; do not silently drop it. |
| 9 | **A seller-supplied "was", "RRP", or percentage** | §6. There is no field for it and there must never be one. |

### 3.2 ⚠️ Limited quantity — honestly out of scope here

The live page promises *"When the quantity runs out the price returns
immediately, for everyone"*
(`.../flash-deals/page.tsx:17`). A `price_list` has no quantity dimension —
`price.min_quantity`/`max_quantity` are per-order bounds, not a deal allowance,
and nothing in `ubid-merchandising` counts units sold. Delivering that promise
means counting against the window, which is a **new** mechanism, not a flag.
**Either it is designed and built, or the copy comes down.** Shipping the deal
without it while the page still promises it would be the dishonesty this lane
exists to avoid. Recommended: **phase it** (§9) and leave the copy until the
phase that earns it.

---

## 4. The buyer surface

### 4.1 The invariants are already published, and they still hold

`apps/storefront/src/app/[locale]/(main)/flash-deals/page.tsx:13-18` is an
honest `ComingSoon` that already states what the mechanic must do. Carried
forward **verbatim**, because each is now backed by code:

1. *"The deal belongs to one seller's offer, never to the whole product."*
   → `price_rule { attribute: 'offer_id' }`, §2.
2. *"A crossed-out price will only ever be a price someone could actually have
   paid, taken from recorded price history — uBid will show no percentage it
   cannot back."* → `displayPriceFor` attaches `was_minor` only when
   `substantiateDiscount` succeeds (`ubid-merchandising/index.ts:164-174`).
3. *"The countdown runs on uBid's clock, not your device's."*
   → the surface must serve `ends_at` from `price_list_ends_at`
   (`index.ts:100`) and the server's `now`; the client renders a delta, never
   compares to `Date.now()` on its own. The shipping lane already paid for the
   two-clocks mistake (ADR-010 §9.3) — do not repeat it on a countdown.
4. *"When the quantity runs out the price returns immediately, for everyone."*
   → **not yet backed.** See §3.2. This one does not hold today.

The home-page module is equally honest and says so in its own header comment:
every tile is drawn, with no product link, no real price and a visibly
non-running clock (`FlashDealsPreview.tsx:6-17`). **Both placeholders are the
right thing and neither should be replaced until the mechanic behind it is
real**; `MarketplaceNav.tsx:18` carries `soon: true` and flips in the same
commit as the real surface, not before.

### 4.2 What gets built

- `GET /store/flash-deals` — live, in-window, public (rule-free) sale lists,
  each row resolved through `displayPriceFor`. Modelled on
  `apps/api/src/api/store/ubid/highlights`, which is the same shape of read for
  C-11 `/best-deals`.
- Per-offer display on the product page, through the same `displayPriceFor`
  call, so one offer cannot show one price in a list and another on its page.
- A countdown component fed by server `ends_at` + server `now` (§4.1.3).
- **No strikethrough unless `was_minor` is present.** When it is absent the
  price renders alone; `unsubstantiated_reason` (`index.ts:121`) is **logged,
  never shown** — it is a diagnostic, not buyer copy. Given D-4, the
  no-strikethrough branch is the *default* path today and must be the
  better-looking one, not an error state.

---

## 5. ⚖️ Rulings owed before implementation

The board names three (`UBID-MASTER-ROADMAP.md:329`, `:293`). Stated precisely:

**1. Commission basis — a commercial decision, not an implementation detail.**
`CommissionModuleService` bases commission on `item.subtotal`
(`packages/core/src/modules/commission/service.ts:211`, plus `item.tax_total`
when `matchedRate.include_tax`). `subtotal` is the line's *actual* price, so a
flash price **cuts uBid's take proportionally and automatically** — a 30% flash
deal is a 30% cut in uBid's revenue on that line, with no code aware that a
promotion happened. Three answers, and the board must pick one:
  - **(a) Proportional (today's behaviour).** uBid co-funds every deal a seller
    runs. Zero code. Zero new surface. A seller can unilaterally reduce uBid's
    revenue, without limit, on every listing.
  - **(b) Commission on the pre-deal base price.** uBid's take is held constant;
    the seller funds the whole discount. Requires the commission basis to know
    the promotion existed — a change to the money lane's inputs, and the line's
    commission would then exceed its stated rate *of what the buyer paid*.
  - **(c) Proportional, with a floor or a per-seller deal budget.** uBid
    co-funds up to a bound.
  ⛔ **Not decided here, and nothing below assumes an answer.** (a) is what the
  code does today, so **shipping C-9 without a ruling IS choosing (a)** — the
  board should know that silence is a decision.

**2. Precedence against Deal Check / PriceProposal (ADR-005 / ADR-006) — can a
flash-priced offer also be bargained?** The *mechanism* already answers this
and the answer is consistent: ADR-006 ruling 5 makes `E` — the lowest price this
buyer can already obtain, *including an active promotion* — the ceiling
(`ADR-006-automated-bargaining.md:60`, invariant 1 at `:315`), and percentage
floors are percentages **of `E`**, so "a promotion never authorises a deeper
discount" (`:61`, invariant 7 at `:343`). `priceContextFor` implements it:
in-window, rule-free promotional lists are folded into the buyer's context
(`apps/api/src/lib/ubid-bargain/pricing.ts:40-52`). **So bargaining on top of a
flash deal already bargains from the flash price, not from the base price, and
cannot compound.** What is left is a *product* ruling, not a mechanism:
  - **(a) Allow both.** Already consistent; the buyer may be countered below the
    flash price. Risk: a flash deal becomes a bargaining anchor, and the deepest
    price uBid ever shows is one it can never substantiate publicly.
  - **(b) Suppress Deal Check while a deal is live** ("this is already the
    seller's deal price"). The ALREADY BETTER response
    (`ADR-006-automated-bargaining.md:251`) is the existing shape for saying so.
  - **(c) Let the seller choose per deal.**
  Also owed: **does an accepted entitlement survive a flash deal that is
  cheaper?** The buyer must pay the lower of the two, and `priceContextFor`
  already takes `MIN` across both — confirm that is intended, not incidental.

**3. May an expired deal ever price a plain cart read?** The invariant answer is
**no** (§6), and C-14's window filter enforces it on every read that goes
through it. The ruling is about the **boundary**: an in-flight cart. A buyer who
added at the flash price three seconds before `ends_at` and checks out ten
seconds after — is the price fixed at add-to-cart, at checkout, or at payment?
  ⛔ A cart is not a price guarantee, and uBid should say which instant governs
  rather than letting Medusa's refresh timing decide. The honest default is
  **re-derive server-side at checkout** — the discipline ADR-006 already uses
  ("checkout re-derives the price server-side",
  `ADR-006-automated-bargaining.md:9`) — which means a buyer can lose the deal
  between cart and pay, and must be *told* clearly when that happens rather than
  being charged a different number silently.

**Also still owed from C-12** (`UBID-MASTER-ROADMAP.md:353`): history retention
period, and whether history is buyer-visible. Neither blocks C-9; the second
becomes more visible once a "was" is finally substantiable.

---

## 6. ⛔ Invariants that must not be crossed

1. **A strikethrough comes from recorded price history — never a seller-entered
   field.** There is no `was_price`, `rrp`, `compare_at` or `discount_pct` input
   anywhere in C-9's write path, and adding one is out of scope permanently, not
   deferred. The only producer of `was_minor` is `substantiateDiscount`
   (`ubid-price-history/index.ts:131`), and the only consumer is
   `displayPriceFor` (`ubid-merchandising/index.ts:165`).
2. **A BASELINE is never a "was".** It records where recording began, not a
   price anyone was observed being offered (`ubid-price-history/index.ts:154-168`).
3. **An expired deal must not price a cart.** Window-filtered on every read
   (`ubid-merchandising/index.ts:81-82`), *and* structurally demoted by the
   sweeper (`:208`) so a read that bypasses C-14 is wrong about less. Two
   independent guards, because `status` alone is unsafe (D-3).
4. **Never show a percentage uBid cannot back.** No "up to", no "was approx.",
   no softened claim. Absent substantiation the price shows alone.
5. **Percentages round DOWN** (`ubid-price-history/index.ts:177-179`).
   Overstating a discount by a rounding step is the error that matters to a
   buyer and to a regulator.
6. **No buyer-scoped price ever reaches a public surface.** The rule-free filter
   (`ubid-merchandising/index.ts:86-87`) is what separates a flash deal from a
   negotiated entitlement; C-14 has a test for it and it must stay green.
7. **A deal belongs to one offer, not to a product** — §2, and the published
   promise at `.../flash-deals/page.tsx:14`.
8. **No bulk re-pricing, ever** (`UBID-MASTER-ROADMAP.md:877`). The recorder is
   an append-only trigger; a bulk pass manufactures thousands of fabricated
   `UPDATED` rows and with them the fake "was" C-12 exists to prevent.
9. **No new price writer.** Every flash price is a `price` row, so the trigger
   sees it. A price written outside `price` is unsubstantiable forever.

---

## 7. 🛑 F-38 — how the launch gate interacts with flash pricing

F-38 (`UBID-MASTER-ROADMAP.md:859`) is a **launch blocker**: of the live PHP
prices, **1,112 are exactly `56.0000 ×` their USD source, one ratio with zero
variance** — the migration says the cloning outright
(`ops/migrations/2026-09-02-php-offer-price-rules.sql:8`). Confirmed unchanged
today: `php 1,214 · eur 1,127 · usd 1,113`. It contradicts ADR-004 ruling 8,
*"No invented foreign exchange."*

**Why this matters more to C-9 than to any other card.** A discount is a *claim
about a base price*. Compute −30% off a fabricated ₱56,000 and uBid has not
merely shown a wrong number — it has published a **quantified claim built on a
number nobody set**. That is the exact dishonesty this lane exists to prevent,
and it is worse than displaying the fabricated price alone, because a percentage
asserts that uBid knows what the thing used to cost.

**🔑 The containment already holds, by luck of good design.** All 1,112 are
recorded as `change_type = BASELINE`, and `substantiateDiscount` refuses a
BASELINE as a "was" (`ubid-price-history/index.ts:157-168`). D-4 shows the
practical consequence: **no PHP price in the catalogue can produce a
strikethrough today.** So a flash deal on a cloned price would show its flash
price and nothing else — no "was", no percentage. The guard holds *without*
C-9 doing anything, and C-9 must not weaken it.

**⚠️ But the containment degrades the moment a seller edits a cloned price.**
The first real `UPDATED` row on a cloned price makes that price substantiable —
and the "was" it substantiates is the **invented** ₱56×. The BASELINE guard
refuses a baseline; it does not refuse a real change *away from* a baseline.
A seller nudging a cloned price up and then running a flash deal would produce a
fully "substantiated" discount off a number uBid invented. **The guard is
narrower than it looks, and C-9 is the first card that can trip it.**

**⚖️ The gate, therefore:**
- **Flash Deals do not launch on PHP prices while F-38 is open.** Not a code
  restriction so much as a release condition: PHP prices must come from real
  seller-set prices or a real FX source with a recorded rate and date, never a
  hardcoded multiplier.
- **Delete nothing, convert nothing, re-price nothing in bulk** — the rows stay
  as evidence, per the owner ruling of 2026-12-25, and invariant 8.
- **Follow F-32: add PH supply beside the EU demo data.** A seller-authored PH
  price gets a real history from its first write, and a flash deal on *that* is
  honest from day one.
- **Recommended, and cheap:** mark the 1,112 cloned prices so a "was" can never
  be drawn from a lineage that begins in a fabricated baseline — a provenance
  flag read by `substantiateDiscount`, not a deletion. ⚠️ This touches C-12 and
  so is a **proposal, not a decision**; recorded here because C-9 is where the
  exposure first becomes real.

---

## 8. Success metric (amendment rule 2)

**Sell-through during a deal window versus the same offer outside it** — the
board's proposal (`UBID-MASTER-ROADMAP.md:292`), adopted. Measurable from data
already captured: `price_list.starts_at`/`ends_at` bound the window, the
`offer_id` price rule identifies the offer, and orders already carry their
offer link (`order_order_line_item_offer_offer`). The same-offer comparison is
what makes it meaningful — a cross-offer or marketplace-wide figure would
measure the catalogue, not the mechanic.

**Secondary, and it belongs to this lane specifically:** the share of flash
deals that can show a substantiated "was". Given D-4 that share is **0% today**,
and tracking it is the only way to tell "the guard is working" from "the surface
is broken" without reading logs.

---

## 9. ✅ Sequence — all credential-free, none requiring a ruling until §9.4

1. **Schedule the sweeper.** A job wrapping `sweepExpiredPriceLists`
   (`ubid-merchandising/index.ts:208`) modelled on
   `apps/api/src/jobs/ubid-payment-sweep.ts`, logging
   `expiredButActiveLists` (`:188`) as a health signal. Idempotent by
   construction (`sweepExpiredPriceLists` on an already-swept list returns
   `[]` — C-14 has the test). Closes D-2. Smallest item, largest safety return,
   **needed whether or not C-9 ever ships**, because the structural defect is
   not C-9's to create — it is already there.
2. **The seller write path** (§3) — `POST /vendor/flash-deals` over
   `createSellerPriceListsWorkflow`, with all nine refusals in §3.1, each with
   its own test and its own mutation control. The two mutants that survived
   C-14's first pass — a draft list pricing, a dearer deal winning — are the two
   refusals most worth a control here.
3. **The seller surface** in the Seller Center: schedule, preview ("this is what
   a buyer will see", rendered from `displayPriceFor` so it cannot disagree with
   the storefront), and end-early.
4. **⚖️ Rulings (§5)** — commission basis, Deal Check precedence, cart boundary.
   Steps 1–3 assume none of them; step 5 cannot start without all three.
5. **The buyer surface** (§4.2) — `GET /store/flash-deals`, the product-page
   display, the server-clock countdown. Replace the `ComingSoon` page and the
   drawn `FlashDealsPreview`, and flip `MarketplaceNav.tsx:18` `soon: true`,
   **in the same commit** — never before.
6. **Limited quantity** (§3.2), or retire the promise at
   `.../flash-deals/page.tsx:17`.

**Failure matrix** (all provable without credentials, against a scratch DB in
the C-14 harness's style): window closes mid-cart ⇒ no expired price survives to
checkout; a deal dearer than base ⇒ refused at write, and even if forced into
the DB, `effectivePriceFor` returns `BASE`; a draft list ⇒ prices nothing; a
rule-carrying list ⇒ never public; a flash deal on a BASELINE-only price ⇒ price
shown, **no strikethrough, no percentage**; a 33.333% discount ⇒ renders 33, not
34; two sellers on one variant, one on deal ⇒ the other seller's price unmoved;
sweeper run twice ⇒ second run sweeps nothing; a cross-currency price row ⇒
refused; another seller's `offer_id` ⇒ refused.

**⛔ Not in scope:** price-drop alerts (D-7), Deal Check V2 (ADR-007, which
stays `RECORDED, NOT STARTED`), store-level bargaining (C-8, parked by the
owner), any change to `packages/core`'s generic price-list routes, any change to
C-12's recorder or C-14's read layer, payments, and anything under
`apps/api/src/lib/ubid-shipping/` or `apps/api/src/api/vendor/shipping/`.

---

## 10. Status of this document

**DESIGN ONLY.** No code was written, no schema was changed, no migration was
run, and the live database was read with SELECT only. The three rulings in §5
are **open**; §5.1 in particular should be read as a warning that *shipping
without a ruling is itself the ruling*.

Under amendment rule 3 this document is what C-9 was missing. **The status
change itself — `DESIGNED (UNVERIFIED)` → `DESIGNED` — is an owner's edit to
`UBID-MASTER-ROADMAP.md`, and this document does not make it.** The roadmap was
not modified.
