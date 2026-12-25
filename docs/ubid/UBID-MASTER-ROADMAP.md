# uBid Master Roadmap — the control document

**Status:** ACTIVE CONTROL DOCUMENT. Created 2026-09-04 under owner authorization
("APPROVED — DOCUMENTATION ONLY. CREATE THE UBID MASTER ROADMAP"). No product code,
schema, deployment or test was created, modified or run to produce it.

**Last reconciled 2026-12-25** against the 71 commits from `4e7ba1a2` to `d0aa3077`.
Between those two commits this board was deliberately not updated, on owner
instruction, while the build ran — so for most of 2026-12-25 it described a system
that had moved on. That is the F-26 defect class applied to the control document
itself, and it is the reason this reconciliation exists. Sections 10 and 11 are new;
F-18, F-30, F-31, F-39, C-9, C-14 and D-1 were corrected in place.

**Why this exists.** Until now the roadmap existed only across conversations, agent
memory, ADRs and freeze records. Both freeze records already defer to it —
`PHASE-2A-SHOPIFY-FREEZE.md:165` and `DEAL-CHECK-V1-FREEZE.md` each say the next step is
"selected from the master roadmap, not chosen ad hoc" — while pointing at a document
that did not exist. A gate deferring to a control that is not written down is a vacuous
gate. This file is that control.

---

## 0. How this board is used

**Rules.**

1. This is the single authoritative roadmap for uBid. Where an ADR, freeze record or
   memory note disagrees with it, the disagreement is a defect in one of them and must
   be resolved explicitly, not silently.
2. **No phase begins without owner selection from this board.** Proximity to completion
   is not a reason to start something.
3. Status is **derived from repository, database and deployment evidence**, never from
   recollection. Where evidence is insufficient the item is marked `UNVERIFIED` and the
   gap is named.
4. Any status change must arrive with its evidence line (commit, freeze record, or a
   reproducible probe).

**Status vocabulary.**

| Status | Means |
|---|---|
| `PROVEN / FROZEN` | Shipped, acceptance-proven, owner-approved freeze record exists. Change requires a ruling. |
| `BUILT` | Code exists and runs in production. No freeze record; not owner-accepted as frozen. |
| `DESIGNED` | A design with owner rulings exists. No implementation. |
| `RECORDED` | Named and captured with intent. No design, no rulings. |
| `NOT STARTED` | Named only. Nothing exists. |
| `UNVERIFIED` | Status could not be derived from evidence in this repository. Suffix, e.g. `DESIGNED (UNVERIFIED)`. |

**Engines.** `SUPPLY` gets inventory onto uBid · `DEMAND` gets people onto uBid ·
`COMPARISON` converts "I'm thinking about buying" into "check uBid first" ·
`FOUNDATION` makes the transaction trustworthy and scalable.

---

## 0.1 Evidence base for every status in this document

⚠️ **"Live" in this document means "present in the development database on the build
machine", never "in production with real buyers".** uBid is being built out; it has not
launched. Owner ruling 2026-12-25: **treat every figure called "live" as dev/test data.**
Orders, customers and addresses below are seed and probe traffic, not trade.

All probes run 2026-09-04 against the uBid build machine `155.117.40.122`, repo `~/mercur`,
branch `ubid/storefront-v1`, HEAD `2d8bc003`, working tree clean. Re-probed 2026-12-25
where corrected below.

| Probe | Result |
|---|---|
| Catalogue (live rows) | 50 products · 250 variants · 1,107 offers · 23 sellers |
| Soft-deleted residue | 107 product rows / 307 variant rows total — 57 products and 57 variants are soft-deleted import residue |
| Department coverage | **50 of 50 live products roll up to `Fashion`. The other 12 departments contain zero live products.** |
| Orders / customers | ~~111 orders · 214 customers~~ → **62 live orders · 174 live customers** (corrected 2026-12-25 — the earlier figures counted soft-deleted rows, the same `deleted_at` error this very section corrects for products). All test traffic. |
| Payment providers | `pp_system_default` **only** — Medusa's manual provider |
| Payout accounts | 0 · payouts 0 |
| Notification providers | `local` only · notifications sent: 0 |
| Fulfillment providers | `manual_manual` · fulfillments 0 · returns 0 |
| Reviews | schema present (Mercur `review` module) · rows 0 |
| Search | no search module in `apps/api/medusa-config.ts`; Algolia code exists only in `packages/registry` (upstream, unwired); no search keys in any `.env` |
| Services | `mercur-api.service`, `mercur-storefront.service`, `nginx.service` all active; `/health` 200, `/seller` 301, storefront 307 |
| Git remotes | `origin` = `github.com/mercurjs/mercur` (upstream). **No uBid remote.** 27 uBid commits; code now has a verified off-box bundle (see [`PRESERVATION.md`](./PRESERVATION.md)), the database does not. |

Two corrections made while gathering this evidence, recorded so the numbers are not
re-derived wrongly later:

- A department roll-up that left-joined without filtering `deleted_at` reported products
  in `Toys & Games`. Those rows are **soft-deleted import residue**. The correct
  recursive roll-up over live products returns `Fashion: 50` and nothing else.
- "Catalogue is footwear only" (carried in memory) is **almost right and worth stating
  precisely**: the live catalogue is footwear *and bags/wallets*, all under `Fashion`.
  The load-bearing fact is not the leaf mix — it is that **12 of 13 departments are empty**.

---

## 0.2 Audit of this document against its own rules — 2026-12-25

The board has stated amendment rules since it was created and **nobody had ever tested it
against them.** All 78 items across 75 cards were enumerated.

**Rule 2 — an item without a success metric "cannot be prioritized and should not be
scheduled".** **25 items (22 cards) fail**, every one of them for the missing success
metric: C-14, D-11, F-1…F-4, F-16, F-17, F-21, F-25…F-40. The pattern is plain — **every
card added after the original drafting omitted it.** Metrics were added on 2026-12-25 for
F-38, F-39, F-40, S-6 and F-18; **the remaining 20 still cannot be scheduled under the
board's own rule.** This is why the launch blocker and the security lane are absent from §7.

**Rule 1 — a status may only change with an evidence line.** **12 items assert a status
with none; 9 of those claim BUILT / PROVEN / FROZEN / FIXED / CLOSED** — F-1…F-4
(`PROVEN / FROZEN`, deferring to "See S-1, S-2, S-3, C-2"), C-14, F-35, F-37, F-25, F-39.
**All 27 commit hashes cited in this document resolve — zero dangling commits.** The
failure is the opposite one: **the fix commits that exist are uncited** — `8fdef7c0`
(F-39), `4be1dc3c` (C-14), `a2489d06` (F-35/F-30), `6c8ca814` (F-34/F-37), `5c03ba77` (F-29).

**🚨 F-21 and F-22 both assert something that is false right now.**
`packages/vendor/dist/extension-targets.js` is **absent**, while `packages/vendor/dist`
exists — so F-22's "12/12 packages build from the restore" does not hold today, and the
Seller Center cannot be rebuilt from the current tree. **This is the exact trap this
document already documents**: `PRESERVATION.md:218` and §F-22 warn that `tsup` can complete
while `generate:targets` does not, and say to verify this file "before trusting any app
build". **It sprang on 2026-12-25** when `@mercurjs/admin` died with
`ERR_WORKER_OUT_OF_MEMORY`. The *served* `/seller` is unaffected — `apps/vendor/dist` is a
prior artifact and still returns 301 — so this is a rebuild blocker, not an outage.
**`packages/core/dist` is also absent.**

**🚨 F-22's remote claim does not hold on this machine.** `github.com/surgechain/ubid` is
**not a remote in this repository** (`origin` is upstream `mercurjs/mercur` only), and the
recorded figures no longer match: **194 tags, not 156; 46 uBid commits, not 27/28.** Under
owner direction the source was instead preserved on 2026-12-25 as a verified, restore-tested
`--all` bundle — see §8.

**Vocabulary drift** six engine names are in use on 11 cards — `Logistics`, `Ops`, `Money`,
`Checkout`, `Merchandising`, `Security` — and **§0 defines only four**.

**⛔ Live systems with no card at all.** Named so they are not mistaken for out-of-scope:
**tax/VAT** (7 tax regions, **0 rates — no PH VAT on any order**), **promotions** (2 live
rows pricing carts), the **commission engine** (commission lines written against every
order), **buyer-initiated returns/claims**, **customer groups** (F-39's PII-leak surface),
**product attributes**, **seller registration/KYC**, and **ADR-001's domain/brand
decisions**. Tax is the one that should worry a reader: a Philippine marketplace charging
no VAT is a compliance question, not a backlog item.

**Stale line references corrected in this pass**, recorded because F-40 exists to catch
exactly this: `ubid-carrier-fulfillment.ts:143` → `:149`, `repo.ts:118` → `:125`,
`ADR-010 §6.1` (no such section), and `grep -c fulfillment apps/api/medusa-config.ts → 0`
(now **7**, since F-34 registered the module).

---

# 1. SUPPLY — get products and sellers onto uBid

### S-1 · Canonical product architecture (one product, many seller offers)
- **Status** `PROVEN / FROZEN` · **Engine** Supply / Foundation
- **Evidence** `ADR-002` invariants; `085caaa3` (a seller's price edit no longer deletes other sellers' prices); `c38dc6b6` (PHP offer prices scoped by `offer_id`, not `region_id`); 1,107 live offers across 50 products.
- **Depends on** —
- **Objective** One product page per real-world item so buyers see sellers compete, rather than duplicate listings.
- **Success metric** Median offers per product > 1 on a catalogue not built by import fixtures.
- **Rulings required** None outstanding.
- **Do not cross** Offer prices are addressed by `offer_id`. A `region_id` rule charged the wrong seller's price once; a vendor `prices` payload is the offer's **complete** set (php-only wipes eur).

### S-2 · Canonical department taxonomy (13 departments)
- **Status** `PROVEN / FROZEN` · **Engine** Supply
- **Evidence** `ADR-003` (frozen 2026-09-02); `0266c8bf`; live tree verified.
- **Depends on** S-1
- **Objective** A stable spine every import source maps into, so catalogue growth does not fragment navigation.
- **Success metric** Every imported product lands in a department without a bespoke mapping rule.
- **Rulings required** None. ADR-003 forbids changing the tree absent a proven structural flaw.
- **Do not cross** Do not restructure departments to fit one import source.

### S-3 · SellerOffer / multi-seller catalogue
- **Status** `PROVEN / FROZEN` · **Engine** Supply
- **Evidence** 1,107 offers / 23 sellers live; two-seller checkout acceptance (`ops/acceptance/two-seller-checkout.py`); tenancy isolation acceptance (`ops/acceptance/ui-tenant-isolation.mjs`).
- **Depends on** S-1, F-7
- **Objective** Multiple sellers priced independently on one product.
- **Success metric** Cross-seller price dispersion visible on the product page for the top N products.
- **Rulings required** None.
- **Do not cross** Pricing isolation between sellers (see C-2). Cross-seller writes must refuse.

### S-4 · CSV importer (Golden Slice)
- **Status** `PROVEN / FROZEN` · **Engine** Supply
- **Evidence** `e7ec45b` (ingestion to checkout), `f55e3b6` (baseline freeze), `ADR-002`.
- **Depends on** S-1, S-2
- **Objective** A seller can put their catalogue on uBid without engineering help.
- **Success metric** A new seller completes an import unaided, with the resulting offers purchasable.
- **Rulings required** None.
- **Do not cross** `ADR-002` invariants; canonical approval ≠ offer publication.

### S-5 · Seller Import Review UI
- **Status** `PROVEN / FROZEN` · **Engine** Supply
- **Evidence** `afc6577`, `7a945a0`; `ops/acceptance/ui-import-review.mjs`; proven through the real Seller Center (B sees A's product; ₱8,848 / ₱9,744 correct).
- **Depends on** S-4, F-16
- **Objective** The seller — not an operator — resolves matches and mismatches.
- **Success metric** Import corrections happen without operator intervention.
- **Rulings required** None.
- **Do not cross** `apps/vendor` ships `packages/vendor`'s **dist** — rebuild it first or the edit silently never ships (see F-21).

### S-6 · Product matcher (first-class, shadow mode first)
- **Status** `BUILT AND WIRED · NEVER RUN` — **corrected 2026-12-25.** The previous status
  `DESIGNED (UNVERIFIED — design not in this repository)` was read as "nothing exists". The
  opposite is nearer the truth: **only the design document was missing.**
- **Evidence** `apps/api/src/lib/ubid-import/matcher.ts` (GTIN-first, built 2026-09-02),
  called by **both** import paths — `apps/api/src/api/vendor/imports/route.ts:6` and
  `apps/api/src/lib/ubid-shopify/ingest.ts:3`; proposal record migrated at
  `ops/migrations/2026-09-02-ubid-import-schema.sql:59-70`. Design now at
  [`ADR-012`](./ADR-012-product-matcher.md), satisfying amendment rule 3.
- **🚨 It has never run on anything.** `ubid_import_job`, `ubid_import_item` and
  `ubid_import_event` are **0 rows each** (probed 2026-12-25). The 193 multi-seller variants
  were **seeded, not matched** — all 1,107 offers created 2026-09-02 by 5 sellers, and
  `offer.sku ≠ variant.sku` on all 1,107.
- **🚨🚨 Its decisive tier matches nothing.** **0 of 250 live variants carry ean, upc or
  barcode.** GTIN is the only auto-grade path. Attribute vectors are also impossible: no
  `brand` column on `product`, 22 attribute values in total. So the matcher as built can
  only ever reach its title tier on this catalogue.
- **⛔ A live hole in FROZEN ADR-002 invariant 7 (M-1)** accepting an `AMBIGUOUS` row with no
  variant chosen silently attaches it to the machine's top guess
  (`apps/api/src/api/vendor/imports/[id]/items/[itemId]/route.ts:96` + `commit.ts:87-88`).
- **Success metric** Proportion of imported rows matched correctly, measured against a
  human-adjudicated sample — **no denominator exists today**, because nothing has been imported.
- **Evidence** Recorded in agent memory as the approved import architecture rev 2 (A/B/C/D approval model, matcher first-class, shadow mode first). **No ADR exists in `docs/ubid/`.** This is an evidence gap of exactly the kind this roadmap was created to close.
- **Depends on** S-4, S-5
- **Objective** Two sellers listing the same real item land on the same product, automatically.
- **Success metric** Match precision/recall measured in shadow mode before any auto-merge is enabled.
- **Rulings required** Auto-merge threshold; what a false merge costs and who reverses it.
- **Do not cross** Never auto-merge into a shared product without a reversal path. Canonical approval ≠ offer publication.
- **Action** Promote the memory-held design to an ADR before this is scheduled.

### S-7 · Shopify connector (Phase 2A)
- **Status** `PROVEN / FROZEN` · **Engine** Supply
- **Evidence** `d6c83b30`; freeze record `31a954dc` / `PHASE-2A-SHOPIFY-FREEZE.md`; 39/39 assertions.
- **Depends on** S-1, S-2, S-6-lite (link durability)
- **Objective** Existing Shopify merchants become uBid sellers without re-keying a catalogue.
- **Success metric** A real merchant connects and syncs without support contact.
- **Do not cross** `packages/core` ships from `.medusa/server`, not `src` — rebuild or the fix never ships. `/ubid/` must stay proxied or OAuth + webhooks 404.
- **Rulings required** None for 2A.

### S-8 · Shopify Phase 2B (scope beyond 2A)
- **Status** `NOT STARTED` · **Engine** Supply
- **Evidence** Named as "next step from the ROADMAP, not ad hoc" in the 2A freeze; no scope document exists.
- **Depends on** S-7
- **Objective** Close whatever 2A deliberately deferred.
- **Success metric** Defined with scope.
- **Rulings required** **Scope itself is unruled.** 2B has no definition today.
- **Do not cross** 2A's frozen invariants.

### S-9 · WooCommerce connector
- **Status** `NOT STARTED` · **Engine** Supply
- **Evidence** Named as a future source in `ADR-003`, `ADR-004` and the import UI (`packages/vendor/src/pages/import/import-page.tsx`).
- **Depends on** S-7 (connector pattern), S-6
- **Objective** Second self-serve supply channel.
- **Success metric** Connector reuses the 2A pattern with no new pricing/tenancy primitives.
- **Rulings required** Whether connector #2 is worth more than catalogue breadth (S-13/S-12) at this stage.
- **Do not cross** Same isolation and durability invariants as 2A.

### S-10 · Shopee / other marketplace import sources
- **Status** `NOT STARTED` · **Engine** Supply
- **Evidence** Named in the import UI and ADRs only.
- **Depends on** S-7, S-6
- **Objective** Reach PH sellers whose catalogue already lives on an incumbent marketplace.
- **Success metric** Seller onboarding time from an existing Shopee store.
- **Rulings required** Terms/ToS position on importing from a competing marketplace — **commercial and legal, not engineering**.
- **Do not cross** Do not build before the ToS question is answered.

### S-11 · AI Store Scan
- **Status** `NOT STARTED` · **Engine** Supply
- **Evidence** Named in both freeze records as explicitly not-to-be-started. No design.
- **Depends on** S-6
- **Objective** Onboard a seller from a URL rather than a file or an OAuth app.
- **Success metric** Time-to-first-offer for a seller with no structured export.
- **Rulings required** Everything: scope, accuracy bar, what a wrong scan costs.
- **Do not cross** A scan proposes; a seller approves. Never publish offers a seller has not seen.

### S-12 · uBid Essentials — manufacturer-direct everyday necessities
- **Status** `RECORDED` — **business / supply + traffic-acquisition program, not a marketplace feature** · **Engine** Supply (+ Demand effect)
- **Evidence** Recorded in agent memory as a supply lane; deliberately no ADR, no scope, no code.
- **Depends on** F-9 (payments), S-13 (seller/supplier acquisition), F-13 (logistics reality)
- **Objective** Source high-frequency everyday necessities as close to manufacturer / direct-import pricing as commercially possible, operate at **deliberately thin but sustainable margins**, and use those products as habitual traffic drivers. The objective is **not margin maximization on Essentials** — it is: *"I need something ordinary. Check uBid first."* Once the buyer arrives for the everyday item, the broader marketplace receives the traffic.
- **Success metric** Repeat purchase rate and visit frequency of Essentials buyers, and **cross-over rate** — the share of Essentials buyers who transact in the wider marketplace. Essentials margin alone is explicitly *not* the metric.
- **Rulings required** (all commercial, none engineering) — category list; margin floor and what "sustainable" means numerically; sourcing and import model; whether uBid holds inventory or contracts a supplier; how Essentials appears next to third-party sellers of the same item; whether Essentials offers participate in Deal Check bargaining at all.
- **Do not cross** This is a sourcing and commercial program. It must not be converted into a Deal Check engineering sprint. It is **not** "copy Amazon Basics" — Amazon Basics is inspiration for the economic concept only, never the brand or the implementation.

### S-13 · Seller acquisition & catalogue expansion
- **Status** `NOT STARTED` · **Engine** Supply
- **Evidence** 23 live sellers; **50 live products, all in `Fashion`; 12 of 13 departments empty.**
- **Depends on** S-4/S-5/S-7 (the tools exist)
- **Objective** Make the catalogue wide enough that "check uBid before you buy" can be true for more than one department.
- **Success metric** Live products in ≥ 6 departments; ≥ 2 competing offers on the top 100 products.
- **Rulings required** Which departments to open first; whether acquisition is operator-led outreach or self-serve.
- **Do not cross** Import residue must stay clean (57 soft-deleted products currently sit behind the live 50 — see F-22).
- **Note** This is the item that makes every Comparison feature worth more. Deal Check on a 50-product single-department catalogue is a proven engine with almost nothing to compare.

---

# 2. COMPARISON — a reason to check uBid before buying elsewhere

**The frozen principle: CHECK UBID BEFORE YOU BUY.** Comparison is not "cheap products".
It answers: *"Before I buy this somewhere else, can uBid get me a better deal?"*

### C-1 · Buy Now
- **Status** `BUILT` (checkout proven; **money rails are not real** — see F-9) · **Engine** Comparison / Foundation
- **Evidence** `ops/acceptance/two-seller-checkout.py`; **62 live orders** (corrected 2026-12-25); payment provider is `pp_system_default` (manual) only.
- **Depends on** F-6, F-9
- **Objective** The dominant, unambiguous path to purchase.
- **Success metric** Buy Now conversion stays dominant over every negotiation path.
- **Rulings required** None.
- **Do not cross** **Buy Now remains dominant; Deal Check remains secondary.** Availability is re-checked at checkout, not only at add-to-cart (the marketplace overselling defect).

### C-2 · Per-seller pricing isolation
- **Status** `PROVEN / FROZEN` · **Engine** Comparison / Foundation
- **Evidence** `085caaa3` and its two follow-up defects (paginated graph companion read; omitting `rules` made prices indistinguishable and the module deleted a seller's price whose id was in the payload); `c38dc6b6`.
- **Depends on** S-1
- **Objective** One seller's price change can never move or delete another's.
- **Success metric** Regression suite stays green across every pricing change.
- **Rulings required** None.
- **Do not cross** Entitlements MUST go through the pricing module — raw SQL is silently ignored by the attribute cache.

### C-3 · PriceProposal V1 (negotiated price entitlement)
- **Status** `PROVEN / FROZEN` (backend) · **Engine** Comparison
- **Evidence** `75115ee8`; 34/34 assertions; ₱13,890 negotiated and ₱25,256 public simultaneously; single-use proven through checkout. Buyer-visible **through Deal Check** (`components/organisms/DealCheck/DealCheck.tsx` → `checkDeal` / `acceptDeal`), which consumes `price_proposal_id`.
- **Depends on** C-2
- **Objective** A buyer-specific price that is real at checkout and cannot leak to anyone else.
- **Success metric** Negotiated-price orders complete at the negotiated amount, never the public one.
- **Rulings required** Whether a **manual** buyer-offer surface is ever wanted (`/make-an-offer` is a `ComingSoon` stub, linked as `soon: true` from nav, footer and how-it-works).
- **Do not cross** Single-use; expiry honoured; entitlement issued through the pricing module.

### C-4 · Automated Bargaining Engine (ADR-006)
- **Status** `PROVEN / FROZEN` as Deal Check V1 · **Engine** Comparison
- **Evidence** `b4c9af63`; `ADR-006` marked implemented and frozen; `apps/api/src/lib/ubid-bargain/{engine,mandate,pricing,dealcheck,types}.ts`; 28/28 Deal Check assertions.
- **Depends on** C-3, C-5
- **Objective** uBid negotiates on the seller's behalf, inside authority the seller granted explicitly.
- **Success metric** Share of Deal Check sessions that end in a completed order at a price the seller authorized.
- **Rulings required** None outstanding for V1.
- **Do not cross** **The effective price is a ceiling** — an offer above a live promo is `ALREADY_BETTER`, never an acceptance. **The counter is a function of (effective price, round, mandate) and never the buyer's amount** — otherwise probes triangulate the floor. **No jitter.** Negotiation is pinned to its mandate version; outstanding counters are honoured. uBid speaks as itself acting on the seller's terms — never implying a human seller replied.

### C-5 · Bargaining Mandate
- **Status** `PROVEN / FROZEN` · **Engine** Comparison
- **Evidence** `b4c9af63`, `9b58817c`; per-listing ownership enforced; cross-seller mandate writes return 404 with zero stray mandates.
- **Depends on** F-7
- **Objective** Seller authority is explicit, private and auditable.
- **Success metric** No mandate is ever consulted that its owning seller did not write.
- **Rulings required** None.
- **Do not cross** **A threshold is not delegation** — automated bargaining requires the explicit grant. The minimum price stays private. Mandate history is immutable. Pause stops new negotiations; accepted entitlements survive to their existing expiry.

### C-6 · Seller Center controls
- **Status** `PROVEN / FROZEN` · **Engine** Comparison / Foundation
- **Evidence** `9b58817c`; freeze record `2d8bc003`; 18/18 assertions; `/seller` serves `<title>uBid Seller Center</title>`.
- **Depends on** C-5, F-16
- **Objective** The merchant operates bargaining themselves.
- **Success metric** A seller configures bargaining with no operator involvement.
- **Rulings required** None.
- **Do not cross** uBid Seller Center branding; no internal terminology ("proposal", "mandate", "ladder", "engine") buyer-side. Build order F-21.

### C-7 · Deal Check V1 buyer surface
- **Status** `PROVEN / FROZEN` · **Engine** Comparison
- **Evidence** `DealCheck.tsx` wired into `ProductDetailsHeader.tsx:190`; `/store/deal-check` live and refusing correctly.
- **Depends on** C-4
- **Objective** "Let's see if uBid can get you a better price" at the point of decision.
- **Success metric** Deal Check engagement rate on product pages, and its effect on conversion versus Buy Now alone.
- **Rulings required** None.
- **Do not cross** Buy Now stays dominant; disclosure wording as ruled.

### C-8 · Store-level bargaining default
- **Status** `DESIGNED — PARKED BY OWNER` · **Engine** Comparison
- **Evidence** Schema already supports it (nullable `offer_id` on the mandate); documented in the Deal Check freeze as the available extension; **deliberately not built**.
- **Depends on** C-5
- **Objective** A seller sets bargaining policy once instead of listing by listing.
- **Success metric** Sellers with > N listings adopt bargaining at all.
- **Rulings required** Whether per-listing overrides beat a store default, and precedence between them.
- **Do not cross** The scope bar: **bargaining is sufficient**. This is cheap whenever wanted; it is not automatically next.

### C-9 · Flash Deals  ✅ **BUILT 2026-12-25**
- **Status** `BUILT` · **Engine** Comparison
- **Reconciled 2026-12-25** design written ([`ADR-013`](./ADR-013-flash-deals.md)) and
  built: `0042e97c` (sellers publish a time-boxed deal), `8c88724d` (effective price +
  sweeper), `e5d1f1ee` (a strikethrough needs a real promotion; both doors gated),
  `c739947a` (exact integer percentages, keyset pagination, one-statement sweep under
  `FOR UPDATE`). **72 assertions** (`ubid-merchandising`). No non-author review of the
  final state is on record, so this is `BUILT`, not `PROVEN`.
- **🚧 Open, and it is the honesty one** `substantiateDiscount` takes the 30-day
  *maximum* with **no dwell requirement**, so list at 2000 → raise to 9000 → drop to 2000
  advertises "was 9000, −77%" for a month. The strikethrough is gated on
  `source === "PROMOTION"`, which narrows it rather than closing it — and C-9 is exactly
  the case that *may* carry a "was". Needs a dwell rule before launch.
- **Evidence** Memory records the mechanic as `price_list` + `rules:{offer_id}`, re-proved 9/9. **No ADR in `docs/ubid/`.** Storefront `/flash-deals` is a `ComingSoon` page that already states the intended invariants; 8 `price_list` rows exist.
- **Depends on** C-2, ~~C-12~~ ✅ **C-12 is now recording (2026-09-04)** — the strikethrough source exists
- **Objective** Time-boxed seller-set prices that make competition visible.
- **Success metric** Sell-through during a deal window versus the same offer outside it.
- **Rulings required** **Commission**: commission bases on `item.subtotal` (`packages/core/src/modules/commission/service.ts:211`), so a flash price cuts uBid's take proportionally — a commercial decision. Also: precedence against Deal Check, and whether flash-priced offers can be bargained at all.
- **Do not cross** A strikethrough must come from **recorded price history, never a seller-entered field**. An expired deal must not still price a plain cart read (known defect in the design work).
- **✅ Action discharged 2026-12-25** the design is now [`ADR-013`](./ADR-013-flash-deals.md),
  satisfying amendment rule 3. C-9 is schedulable once its three rulings are made.
- **🔑 It is less work than the card implies** C-12 and C-14 already built the read layer;
  C-9 is mostly a vendor write path plus a buyer surface — **and the wiring C-14 never got**.

### C-14 · Merchandising price resolution  ✅ **BUILT AND WIRED — the technical half of C-9**
- **Status** `BUILT` · **Engine** Comparison / Merchandising
- **Reconciled 2026-12-25** it was built and **reachable from nothing** — the fourth such
  defect found that day. Wired at `8c88724d` (store route + sweeper), hardened at
  `e5d1f1ee` and `c739947a`. The sweeper race is now one statement under `FOR UPDATE`;
  reverting it to two statements kills only the *new* concurrency test, because the race
  had **zero** prior coverage.
- **Why it exists** C-12 records what prices *were*; this answers what a buyer
  *sees now* and what uBid may honestly *say* about it. Together they are the
  "was ₱1,999, now ₱1,499, −25%" surface without inventing a reference price.
- **Built** `apps/api/src/lib/ubid-merchandising/` — `effectivePriceFor`
  (public, window-aware, **point-in-time**), `displayPriceFor` (the was/now
  pair, drawn only from C-12), `expiredButActiveLists` and
  `sweepExpiredPriceLists`.
- **🔑 Does not duplicate `ubid-bargain/pricing.ts`.** That module answers
  "what can THIS buyer already pay" for the negotiation engine and is
  buyer-scoped by design; this one is the public counterpart. Buyer-specific
  entitlement logic stays where it was, because a negotiated price belongs to
  one buyer and must never reach a public surface — proven by a test that a
  rule-carrying price list is never surfaced publicly.
- **🔑🔑 A strikethrough exists only when history backs it.** `displayPriceFor`
  attaches `was_minor` only when `substantiateDiscount` succeeds; otherwise it
  returns the price alone and records why. A BASELINE never becomes a "was".
  There is no code path in the module by which a seller-entered field or a
  computed guess becomes a strikethrough.
- **Refuses** expired deals, not-yet-started deals, **draft** (unpublished)
  deals, promotions **dearer than the base price**, buyer-scoped lists, and
  cross-currency bleed. Each has its own test.
- **Evidence** 19 assertions; **12/12 mutation controls killed**. Two survived
  the first pass — a draft list pricing, and a dearer "deal" winning — both
  real coverage gaps, closed and re-killed.
- **🚨 A correction to an earlier claim.** I reported six production price
  lists as `status='active'` with `ends_at` past, implying a live defect.
  Rechecking with `deleted_at` included: **all eight lists are soft-deleted**,
  so none can price anything today. The defect is **structural, not live** —
  nothing demotes a sale list when its window closes, so `status` alone is
  unsafe for any read to trust. The window filter and the sweeper are the
  guard for when a real, undeleted flash deal exists.
- **⛔ Still gated** C-9 Flash Deals needs three rulings — commission basis,
  precedence against Deal Check, and whether flash-priced offers can be
  bargained at all. None of them block this layer, and none were assumed.

---

### C-10 · ADR-007 — Deal Check V2 / Best Executable Deal Across Sellers
- **Status** `RECORDED, NOT STARTED` · **Engine** Comparison
- **Evidence** `docs/ubid/ADR-007-deal-check-v2.md` — "No design ruling has been made and no code exists."
- **Depends on** C-4, S-13 (needs competing offers to be worth anything)
- **Objective** Answer "who on uBid can actually give me the best price for this, right now".
- **Success metric** Meaningless until products routinely carry multiple competing offers.
- **Rulings required** All of ADR-007 §"What must be decided before it is built".
- **Do not cross** **Remains NOT STARTED.** Fairness across sellers; no seller's floor may be inferable from another seller's outcome.

### C-11 · Best-deals / marketplace comparison surfaces
- **Status** `BUILT` · **Engine** Comparison
- **Evidence** `/best-deals` (52 lines, `getHighlights`) — "products where the cheapest seller undercuts the dearest by the most", computed from live seller prices.
- **Depends on** S-3
- **Objective** Make cross-seller competition legible without a negotiation.
- **Success metric** Traffic and conversion from the surface; requires catalogue breadth (S-13) to mean anything.
- **Rulings required** Whether this becomes a primary landing surface.
- **Do not cross** A saving shown must be a saving a buyer could actually take.

### C-12 · Price history recorder  ✅ **RUNNING IN PRODUCTION**
- **Status** `RECORDING SINCE 2026-09-04` — no longer blocking C-9 · **Engine** Comparison / Foundation
- **Evidence at close** `ubid_price_history` live in production with a
  **BASELINE of 3,454 prices** (₱10.00 – ₱64,456.00) and **0 live prices
  without a history row**. 26 assertions, **12/12 mutation controls killed**.
- **Depends on** C-2
- **Objective** Every price uBid ever showed is recorded, so any claim about a discount is backed by a price someone could have paid.
- **Success metric** Any strikethrough or "was" price is reconstructible from recorded history.
- **Rulings required** Retention period; whether history is buyer-visible.
- **Do not cross** Never show a percentage uBid cannot back.
- **Note** This is cheap now and impossible retroactively. Every day it is not running is history permanently lost.
- **🔑🔑 Capture is a DATABASE TRIGGER, not application code.** There are ~10
  price write paths across `packages/core` workflows and `apps/api`, and the
  pricing module also writes on its own — this lane has already seen it delete
  a seller's price by itself. An application-layer recorder would have missed
  exactly the writes nobody remembered to instrument. A test writes to `price`
  with **raw SQL** specifically to prove the trigger still captures it.
- **🔑 Recording can never break selling.** The trigger swallows its own errors,
  because a lost history row is a gap we can detect while a failed price write
  is a seller who cannot trade. That trade is only acceptable because the gap
  IS detectable — `findUnrecordedPrices` and `findDivergedPrices` exist for
  exactly that, and both are proven in each direction (a positive control
  asserts a healthy record reports clean, so a green reconciliation means
  something).
- **🔑🔑 A BASELINE may never back a discount claim.** The baseline records
  where history *starts*; it is not a price anyone was observed being offered.
  Using it as a "was" would assert knowledge of a period uBid has none of —
  the one dishonest move this card exists to prevent. `substantiateDiscount`
  refuses it explicitly, and a mutation removing that refusal is killed.
- **🔑 Percentages round DOWN.** Overstating a discount by a rounding step is
  the error that matters to a buyer and to a regulator.
- **What it captures** create, update, soft-delete (Medusa's own mechanism),
  hard delete, and moves onto a `price_list` — the Flash Deals mechanic. A write
  that changed nothing a buyer could see is deliberately **not** recorded.
- **⚖️ Two rulings still owed** — **retention period** and **whether history is
  buyer-visible**. Neither blocks recording. Defaults are retain-everything and
  not-buyer-visible, both reversible.
- **⛔ What this does NOT do** it records prices; it does not yet compute an
  *effective* price across price lists and rules at a point in time. C-9 will
  need that, and it is a strictly additive read over data now being captured.

### C-13 · Future price comparison beyond uBid (off-marketplace)
- **Status** `NOT STARTED` · **Engine** Comparison
- **Evidence** None. Implied by "CHECK UBID BEFORE YOU BUY" — the promise is comparative against *elsewhere*, and today uBid can only compare against itself.
- **Depends on** S-13, C-10
- **Objective** Make the core promise literally checkable.
- **Success metric** Buyers arriving specifically to check uBid against another retailer.
- **Rulings required** Everything — data sources, legality, accuracy liability. **Not scheduled; recorded so the promise/capability gap is visible.**
- **Do not cross** Never display a competitor price uBid cannot substantiate.

---

# 3. DEMAND — reasons to come to uBid before knowing what to buy

**This is uBid's weakest engine and the board should show it plainly.** Every item below
is either a `ComingSoon` placeholder or a name. **Nothing in this section is designed,
and no item here may be designed or implemented without owner selection.**

Six buyer-facing surfaces already exist as honest `ComingSoon` pages —
`/flash-deals`, `/wanted`, `/make-an-offer`, `/price-drops`, `/live` — and their nav and
footer entries are marked `soon: true`. That is the right way to hold a promise open, and
it also measures the gap: the storefront already names demand mechanisms uBid does not have.

### D-1 · Wanted — buyer demand posts  ✅ **BUILT 2026-12-25**
- **Status** `BUILT` · **Engine** Demand
- **Evidence** `902191f0` (model, routes, moderation), `2f829d7d` (abuse caps + a
  testable privacy claim). **61 assertions** (`ubid-wanted`).
- **🔑 Abuse caps are `AFTER INSERT` triggers, not `BEFORE`** — a `BEFORE` row trigger
  cannot see its own statement's rows, so one `INSERT … generate_series(1,500)` would pass
  a `BEFORE` cap five hundred times.
- **🔑 The privacy claim is falsifiable now** seller reads run through a recording SQL
  runner that keeps the **raw** rows, so widening the query to `p.*` fails 2 tests where
  the old suite failed 0.
- **🚧 Open** the abuse caps are racy under READ COMMITTED; they need
  `pg_advisory_xact_lock` in the trigger, as the rewards ledger already has.
- **Depends on** F-18 (notifications — sellers must be told), S-13 (sellers who can answer)
- **Objective** Invert the marketplace: the buyer posts, sellers come to them. Generates demand signal uBid does not otherwise have.
- **Success metric** Response rate to posts, and share of posts that end in a transaction.
- **Rulings required** All. Whether responses are private or public; whether they are offers with prices; abuse and spam control; whether Wanted feeds S-13 sourcing.
- **Do not cross** No design or code without an owner ruling.
- **Note** Wanted is the one Demand item that also produces **supply intelligence** — it tells uBid what to source (S-12/S-13).

### D-2 · Copilot
- **Status** `NOT STARTED` · **Engine** Demand
- **Evidence** Named in both freeze records as not-to-be-started. No design.
- **Depends on** F-11 (search), S-13 (a catalogue worth guiding through)
- **Objective** Help a buyer who knows the need but not the product.
- **Success metric** Assisted sessions converting above unassisted.
- **Rulings required** All, including what it may claim about price and availability.
- **Do not cross** It must never state a price or a saving uBid cannot back.

### D-3 · Personalized discovery
- **Status** `NOT STARTED` · **Engine** Demand
- **Evidence** None.
- **Depends on** F-19 (analytics — there is no behavioural data today), S-13
- **Objective** A reason to open uBid with no specific item in mind.
- **Success metric** Return visit rate; sessions per buyer per month.
- **Rulings required** Personal-data position; what may be tracked.
- **Do not cross** Privacy commitments once made are frozen.

### D-4 · Creator / video commerce
- **Status** `BUILT (shell only — no backend)` · **Engine** Demand
- **Evidence** `/videos` renders `VideoRail`, whose own source says: "There is no video backend: no upload, no storage, no player, no stream" — it uses `PLACEHOLDER_VIDEOS`. `/live` is a `ComingSoon` stub.
- **Depends on** F-5 (media/storage at video scale), D-5
- **Objective** Content that brings people in before intent exists.
- **Success metric** Traffic and transactions originating from content surfaces.
- **Rulings required** Whether uBid invests in creator supply at all; who produces the content.
- **Do not cross** The shell must not be presented as a live capability.

### D-5 · Social / community commerce
- **Status** `BUILT (merchandising surface, real catalogue data)` · **Engine** Demand
- **Evidence** `/trending` renders `TrendingRail` — creator framing, but "its price and its link are real catalogue data, so the shoppable path works".
- **Depends on** S-13
- **Objective** Social proof as a browsing reason.
- **Success metric** Engagement and click-through into product pages.
- **Rulings required** Whether the creator framing implies people uBid does not have — a truthfulness question.
- **Do not cross** Do not imply real creators or real endorsements that do not exist.

### D-6 · Alerts / watchlists
- **Status** `NOT STARTED` · **Engine** Demand
- **Evidence** No watchlist or saved-item code anywhere.
- **Depends on** **F-18 (notifications — 0 notifications have ever been sent)**, F-6
- **Objective** A reason for uBid to contact a buyer who is not currently shopping.
- **Success metric** Return-visit rate from alerts; unsubscribe rate as the guardrail.
- **Rulings required** Channel (email/SMS/push); frequency caps; consent model.
- **Do not cross** Notification volume must never become the metric.

### D-7 · Price-drop / deal alerts
- **Status** `RECORDED` (buyer page is a `ComingSoon` stub) · **Engine** Demand
- **Evidence** `/price-drops` `ComingSoon` page. **A price drop cannot be detected without C-12 (price history recorder).**
- **Depends on** **C-12**, F-18, D-6
- **Objective** Convert "I'll wait for it to get cheaper" into a returning visit.
- **Success metric** Alert → visit → purchase rate.
- **Rulings required** What counts as a drop worth sending.
- **Do not cross** Every claimed drop must be backed by recorded history.
- **Note** This is the clearest example of a Demand mechanism blocked by a small, cheap, unstarted Comparison item.

### D-8 · Local discovery
- **Status** `NOT STARTED` · **Engine** Demand
- **Evidence** None.
- **Depends on** F-13 (logistics/locality data), S-13
- **Objective** PH-specific advantage incumbents serve poorly.
- **Success metric** Conversion lift for locality-matched buyers and sellers.
- **Rulings required** All.
- **Do not cross** —

### D-9 · Saved searches
- **Status** `NOT STARTED` · **Engine** Demand
- **Evidence** None; no search backend exists to save against (F-11).
- **Depends on** F-11, F-18
- **Objective** Persistent buyer intent uBid can act on later.
- **Success metric** Saved-search → return-visit rate.
- **Rulings required** All.
- **Do not cross** —

### D-10 · Demand aggregation
- **Status** `NOT STARTED` · **Engine** Demand
- **Evidence** None.
- **Depends on** D-1
- **Objective** Aggregate many buyers wanting the same thing into a sourcing or pricing event.
- **Success metric** Aggregated demand converted into a sourced supply commitment.
- **Rulings required** All — including whether aggregated demand creates any obligation to buyers.
- **Do not cross** Never commit buyers to a purchase they did not make.

### D-11 · Other demand-generation mechanisms *(recorded for completeness; no owner ruling)*
- **Status** `NOT STARTED` · **Engine** Demand
- **Evidence** None. Listed so the board is not silently incomplete: organic/SEO acquisition (the storefront's category and product pages are the only durable acquisition asset uBid has), paid acquisition, referral, and retention/lifecycle messaging.
- **Depends on** F-19 (nothing here is manageable without measurement)
- **Objective** Named so the Demand engine is not mistaken for a five-feature list.
- **Rulings required** Whether any belongs on the roadmap at all.
- **Do not cross** —

---

# 4. FOUNDATION — what makes the transaction trustworthy and scalable

### F-1 · Canonical catalogue · F-2 · Variants · F-3 · SellerOffers · F-4 · Pricing isolation
- **Status** `PROVEN / FROZEN` · See S-1, S-2, S-3, C-2. 50 products / 250 variants / 1,107 offers live.
- **Do not cross** Offer-scoped pricing rules; complete `prices` payload semantics; pricing module for entitlements.

### F-5 · Media / file storage
- **Status** `BUILT (development-grade)` · **Engine** Foundation
- **Evidence** `@medusajs/medusa/file-local` only, with a `backend_url` that must be the public origin or every image URL resolves to localhost.
- **Depends on** —
- **Objective** Images that survive scale and a machine move.
- **Success metric** Media served independently of the app host.
- **Rulings required** Object storage / CDN choice.
- **Do not cross** Local file storage is single-disk (see F-20).

### F-6 · Checkout
- **Status** `BUILT / PROVEN (mechanically)` · **Engine** Foundation
- **Evidence** `two-seller-checkout.py`; **62 live orders** (corrected 2026-12-25); negotiated-price checkout proven.
- **Depends on** F-9
- **Objective** A purchase completes correctly across multiple sellers.
- **Success metric** Real completed orders with money moved.
- **Do not cross** Availability re-checked at checkout (overselling defect); negotiated entitlement single-use.
- **Rulings required** None mechanically — but see F-9: **no real money has ever moved.**

### F-7 · Seller tenancy
- **Status** `PROVEN / FROZEN` · **Engine** Foundation
- **Evidence** `ui-tenant-isolation.mjs`; the Deal Check lane found and closed a cross-seller mandate write (now 404, zero stray rows).
- **Objective** A seller can never read or write another seller's data.
- **Success metric** Every new vendor route ships with an ownership assertion that fails first.
- **Rulings required** None.
- **Do not cross** **Test the refusal, not the victim's row.** A test that checks the victim is unchanged passes while the boundary is broken.

### F-8 · Inventory
- **Status** `BUILT` · **Engine** Foundation
- **Evidence** `packages/core/src/workflows/cart/steps/assert-offer-availability.ts`; the overselling defect (availability checked at add-to-cart and never again — a plain buyer bought at zero stock) was found and fixed.
- **Objective** uBid never sells what a seller cannot ship.
- **Success metric** Zero oversells at real volume.
- **Rulings required** Oversell policy when it happens anyway.
- **Do not cross** Availability is re-asserted at completion.

### F-9 · Payments  ⚠ **HARDEST GAP ON THE BOARD**
- **Status** `NOT STARTED (production)` · **Engine** Foundation
- **Evidence** `payment_provider` contains **`pp_system_default` only** — Medusa's manual provider. No Stripe, no PayPal, no local PH rails (GCash/Maya/bank transfer). All **62 live orders** are manual-provider test orders (corrected 2026-12-25).
- **Depends on** —
- **Objective** uBid can take money.
- **Success metric** One real buyer pays one real seller.
- **Rulings required** Provider(s) for PH; card versus e-wallet versus bank; who holds funds between purchase and payout; refunds.
- **Do not cross** Nothing that touches money ships without an acceptance run that proves the money moved, not that the route returned 200.
- **Note** **Every Comparison feature — Deal Check, PriceProposal, Flash Deals — negotiates a price that cannot yet be paid.** This is the single fact the board should make impossible to overlook.

### F-10 · Payouts to sellers
- **Status** `NOT STARTED (production)` · **Engine** Foundation
- **Evidence** `payout_account` 0 rows, `payout` 0 rows. `packages/providers/payout-stripe-connect` exists upstream but is unconfigured.
- **Depends on** F-9
- **Objective** Sellers get paid.
- **Success metric** One real payout settled.
- **Rulings required** Payout rails for PH; schedule; commission collection timing.
- **Do not cross** Commission bases on `item.subtotal` (`commission/service.ts:211`) — payout and commission must agree exactly.

### F-11 · Search
- **Status** `NOT STARTED (unconfigured)` · **Engine** Foundation
- **Evidence** No search module in `medusa-config.ts`; no search keys in any `.env`; Algolia code exists only in `packages/registry` (upstream, unwired). Storefront has search UI components (`NavbarSearch`, `ProductSearchSidebar`, `SearchProductsListing`) but no search backend behind them.
- **Depends on** S-13 (a catalogue worth searching)
- **Objective** A buyer can find an item by name.
- **Success metric** Zero-result rate on real queries.
- **Rulings required** Provider (Algolia / Meilisearch / Postgres); cost.
- **Do not cross** Search must respect offer availability and seller status.
- **Note** Blocks D-2 (Copilot) and D-9 (saved searches). At 50 products browsing suffices; at 5,000 it does not.

### F-12 · Reviews / reputation
- **Status** `BUILT (upstream schema) — UNPROVEN` · **Engine** Foundation
- **Evidence** Mercur `review` module and tables present (`review`, `product_product_review_review`, `seller_seller_review_review`); **0 rows**. No uBid acceptance covers it.
- **Depends on** F-6, real orders
- **Objective** A buyer can trust a seller they have never bought from.
- **Success metric** Review coverage on sellers with orders.
- **Rulings required** Who may review; moderation; whether reviews affect ranking or Deal Check.
- **Do not cross** Reviews must attach to verified purchases.

### F-13 · Logistics / fulfillment  ▶ **LANE OPEN — ADR-010**
- **Status** `PLUMBING EXISTS · NOTHING SHIPPABLE` · **Engine** Foundation
- **Evidence** `fulfillment_provider` = `manual_manual`; **0 fulfillments, 0
  returns** across **62 live orders** that all selected a shipping method (corrected 2026-12-25).
- **Audited 2026-09-04 (ADR-010).** Mercur already provides the entire
  fulfillment data model — seller-scoped fulfillment sets, service zones,
  shipping options and rules, fulfillment/shipment/return routes, and Seller
  Center + storefront UI. **uBid needs no fulfillment plumbing of its own.**
  What it lacks is a carrier, an origin address, and shippable product data.
- **🔑 Structural fact the lane rests on** `order_order_seller_seller` =
  **62 links / 62 live orders** / **0 orders spanning two sellers** (figure corrected
  2026-12-25; **the conclusion was re-probed and survives** — still zero). A multi-seller
  cart is *already* split one order per seller, so per-seller shipments are the
  natural unit — the same structure the payments allocation loader uses.
- **Depends on** F-6 · spawns **F-30, F-31, F-32**
- **Objective** The item actually arrives.
- **Success metric** One real delivery and one real return completed.
- **Rulings required** COD authority (§6.1 of ADR-010 — a second settlement path
  into the ledger); who pays shipping; reweigh liability; whether the payout
  hold clock starts at DELIVERED; failed-delivery policy; return policy.
- **Do not cross** A marketplace promise about delivery must be one uBid can keep.

---

### F-30 · No product is shippable — zero weight, zero dimensions  🔧 **CHECK BUILT · 🔒 ISOLATION FIXED · CATALOGUE DATA OWED**
- **Status** `BUILT` (the refusal) / `NOT STARTED` (the data) · **Engine** Logistics
- **Reconciled 2026-12-25** the *gate* is built and tested: `9c41ec65` (refuse to rate or
  book a parcel nobody measured), `54c19eaf`, `2f2ac6d6` (the parcel is rebuilt from the
  database, not taken from the caller). 243 assertions across `ubid-shipping`.
  `quoteShipment` no longer converts the gate's refusal into a fallback price.
  **No weight has been invented.** See §11.3 for the data owed.
- **Evidence** `product_variant`: **307 total — 250 live, 57 soft-deleted.**
- **🔑 Corrected 2026-12-25: the measurements are `NULL`, not `0`.** Not one row holds a
  literal `0`. This matters because ADR-010 §9.2 makes "zero is wrong, not missing"
  load-bearing — so **any validation or backfill written against `weight = 0` matches
  nothing at all.**
- **🚨 Corrected 2026-12-25: all 50 live products DO carry a weight** (1200 g × 40,
  400 g × 10) — unsourced seed data the ADR states does not exist. **A backfill must not
  overwrite these, and must not trust them either.** They sit exactly where a careless
  "fill the gaps" pass would pick them up and treat them as measured.
- **Why it matters** Every carrier prices on chargeable weight (the greater of
  actual and volumetric). A rate call today can only be made by **inventing a
  weight**, and an invented weight produces a quote the carrier will not honour:
  the courier reweighs at pickup and someone eats the difference. Blocks
  quoting, booking and COD alike.
- **Owed** Weight/dims for 307 variants, an import path that requires them, and
  a publish-time gate: a variant with no weight cannot be published to a
  carrier-rated shipping option.
- **🔑 Not J&T work.** This blocks LBC, Ninja Van and 2GO identically. It is
  catalogue data, and it is the largest item in the lane.
- **✅ Built (Phase A)** `ubid_variant_shipping` with canonical integer units
  (grams, millimetres), an explicit `shippable_state`, a stated `source`, and a
  DDL constraint that makes `SHIPPABLE` unclaimable without all four
  measurements **and** a real source. Publish gate names the missing field
  rather than just refusing. Shopify import maps grams, kilograms, pounds and
  ounces and **drops an unrecognised unit rather than guessing** — a pound read
  as a kilogram is a 2.2× error that looks plausible.
- **🔑🔑 A weight WITHOUT dimensions stays INCOMPLETE.** Tempting to accept,
  and wrong: no dimensions means no volumetric weight, and for a light bulky
  parcel — which is this catalogue's entire footwear stock — volumetric is the
  number that bills.
- **⛔ Still owed** the measurements themselves for 307 variants. Deliberately
  NOT invented to make tests pass: an invented weight produces a quote the
  carrier will not honour, and the courier re-weighs at pickup. Production
  `ubid_variant_shipping` is **0 rows** and `product_variant` still measures
  **307 / 0 / 0**.

---

### F-31 · There is no Philippine origin address anywhere  🔧 **BOOKING WIRED 2026-12-25 · SELLER DATA OWED**
- **Status** `BUILT` (the path and the refusal) / `NOT STARTED` (the data) · **Engine** Logistics
- **Reconciled 2026-12-25** the unwired booking path below is **fixed**: `aefef66d` (the
  provider actually books, and serviceability can become true), `76ceceeb` (validate the
  destination; stop pretending metadata is verified), `fe522a6e` (the order decides whose
  shipment this is, not the request), `3a611c33` (cancellation reaches the row; a waybill
  per fulfillment). Tests enter through the provider or the route, never by importing the
  function — which was the original defect.
- **🚧 Verification exists but verifies nothing yet**: it demands a connected carrier, so
  no seller can be marked `SERVICEABLE` until J&T credentials arrive. That is the correct
  answer rather than a workaround, and it means F-31 is not closed.
  **No origin address has been invented.** See §11.3 for the data owed.

> **⛔ ADR-010 §10.2 is REOPENED** (owner ruling 2026-12-25). Its text is deliberately left
> unreworded, so the claim and its refutation sit side by side.

- **🚨🔑 The booking path is wired to nothing — the same class of defect as F-26.**
  Verified three ways on 2026-12-25, by two independent audits and then by hand:
  1. **`bookShipment` has no production caller.** Every reference is its own unit spec or
     `integration-tests/.../ph-fulfillment-lifecycle.spec.ts:26`, which **imports the
     function directly** instead of reaching it through the application.
  2. **The Medusa provider does not call it.**
     `apps/api/src/modules/ubid-fulfillment/services/ubid-carrier-fulfillment.ts:143`
     carries the comment *"Booking runs through lib/ubid-shipping/booking.ts, which owns
     the idempotency key, the origin gate and orphan-waybill recovery"* — then returns
     `{ data, labels: [] }` without calling any of it. **The delegation the comment
     asserts does not exist in code.**
  3. **Nothing in production can set `serviceability = 'SERVICEABLE'`.** The only writer is
     `repo.ts:118`, which sets `'UNKNOWN'` on address edit. `'SERVICEABLE'` appears only in
     a test and in the migration's CHECK constraint.
- **🔑 So `assertOriginUsable` is a genuine fail-closed gate that sits OFF the production
  path — and could not be passed even if it were wired.** ADR-010 §10.2's "proven through
  the real application path" holds only in the sense that **nobody can book at all.** Real
  seller addresses alone cannot close F-31: **a serviceability verification path is also
  owed.**
- **⛔ Queued as ONE ticket** (owner 2026-12-25, after F-30 isolation and the FX gate): the
  provider calls `bookShipment` (idempotency key, origin gate, orphan-waybill recovery); a
  verification path that can set `SERVICEABLE`; and **tests that enter via the provider or
  the route, never by importing the function.** Tier A review.
- **🔑 Reuse, do not rebuild** PH province data already exists — 77 ISO 3166-2 entries at
  `packages/vendor/src/lib/data/country-states.ts:780`. PSGC regions, cities, barangays and
  city↔ZIP are what is actually missing.
- **Status** `HARD BLOCKER · CREDENTIAL-FREE` · **Engine** Logistics
- **Evidence** The `seller` table has **no address columns** (23 columns
  audited — name, handle, email, logo, currency_code, status, phone, … and no
  street/city/province/postal). The only addresses in the system are 6 stock
  locations: Berlin DE, Amsterdam NL, Munich DE, Paris FR, Madrid ES, and one
  empty `probe-loc`.
- **Corrected 2026-12-25** it is **5** live stock-location addresses — `probe-loc` is
  soft-deleted — `DE` 2 · `NL` 1 · `FR` 1 · `ES` 1 · **`PH` 0**, all with NULL
  province/postal/phone. The audit also **missed 40 live `seller_address` rows**.
  **Those 40 are test data, not real seller data** (owner asked; nothing deleted or
  edited): 40 rows carry only **2 distinct street values** — `1 St` ×38 and `1 Test St`
  ×2 — and 2 distinct phones, all Berlin/`de`, all created inside the 2026-09-02→04
  seller-registration probe window.
- **Why it matters** A waybill needs a real, serviceable pickup address with a
  contact name and phone. uBid cannot produce one for any seller, so **no
  carrier integration can be booked** however good the adapter is.
- **Owed** `ubid_seller_pickup_address` with the **4-level PH address model
  (region / province / city / barangay)**, Seller Center UI, serviceability
  check. Deliberately not columns on `seller`: a seller may ship from several
  origins later, and one-address-per-seller would have to be undone.
- **✅ Built (Phase A)** `ubid_seller_pickup_address` with the four-level PH
  hierarchy, contact name and phone, per-carrier location codes (codes, never
  secrets), and serviceability state. DDL refuses a blank barangay for PH,
  refuses a self-asserted `SERVICEABLE` without a verification timestamp, and
  allows only one default origin per seller. `assertOriginUsable` **fails
  closed**: no origin, an incomplete origin, or `UNKNOWN` serviceability all
  refuse before any carrier is called.
- **🔑 UNKNOWN is refused as firmly as NOT_SERVICEABLE** — "we have not checked"
  is not "it is fine".
- **⛔ Still owed** real pickup addresses from real Philippine sellers.
  Production `ubid_seller_pickup_address` is **0 rows**.

---

### F-35 · Carrier abstraction + mock PH carrier  ✅ **BUILT AND PROVEN (credential-free)**
- **Status** `PROVEN AGAINST A MOCK · AWAITING A REAL CARRIER` · **Engine** Logistics
- **Built** `lib/ubid-shipping/carrier/{base,normalize,mock-ph}.ts`, plus the
  event inbox, processing, rating and booking modules. Medusa's
  `AbstractFulfillmentProviderService` remains the fulfillment authority; this
  is the narrow carrier-facing seam behind it, **not** a parallel system.
- **Evidence** 91 assertions across 3 suites; **19/19 mutation controls
  killed**; 5 tables live in production at 0 rows.
- **🔑🔑 The isolation promise is executable, not prose.** A guard scans every
  file under `apps/api/src` for carrier tokens (`j&t`, `jtexpress`, `JT_*`,
  `ninjavan`, `lbc_express`, `flash_express`) and fails if one appears outside
  a carrier's own module. Its **positive control caught a vacuous version of
  itself**: the first `ROOT` path was one directory short, so the scan walked
  **0 files and passed**. It now asserts it found source before asserting it
  found no offenders.
- **🚨 A real defect the tests caught** — the first `processEvent` ordered
  same-stage events by comparing the carrier's `occurred_at` to the row's
  `updated_at`. Two different clocks: a genuine second delivery attempt,
  timestamped hours earlier by the carrier, read as **stale and was discarded**,
  so a real re-delivery would silently never appear. Fixed with a
  `last_event_at` column holding the carrier's own clock.
- **⛔ Not built** COD settlement — capability flag only, per the ruling. No
  remittance or ledger logic; courier collection is a second source of
  financial truth and needs its own ruling.

---

### F-36 · `integration-tests/.env.test` carried a stale database credential  ✅ **CLOSED**
- **Status** `TOOLING` · **Engine** Ops
- **Evidence** `.env.test` sets `DB_USERNAME=postgres` with a password that the
  server rejects: `psql -U postgres` fails with
  `password authentication failed` using both that password and the `mercur`
  one, while `psql -U mercur` succeeds and the role **can create databases**.
- **Why it matters** Every database-backed unit spec creates a scratch database
  in `beforeAll`. With the stale credential the whole suite fails at setup with
  20+ identical auth errors, which reads like twenty broken tests rather than
  one broken credential — the failure mode most likely to make someone
  "fix" working code.
- **Workaround in use** run with `DB_USERNAME=mercur DB_PASSWORD=$(cat
  ~/.mercur_dbpass) DB_HOST=127.0.0.1`.
- **✅ Fixed (Phase B), narrowly.** `.env.test` is **tracked in git**, so
  committing the working password would have published a live credential.
  Instead the file names the working role (`mercur`) and **requires the password
  from the environment**, and `setup.js` fails once, loudly, with the exact
  command to use rather than twenty times cryptically.
- **Proof it was the blocker** the existing `shipping-profiles` integration
  suite went **14 failed → 14 passed** with no change to that suite.

---

### F-37 · Medusa does not gate shipping-option creation on the provider  ✅ **CLOSED (guarded)**
- **Status** `FOUND BY TEST · GUARDED` · **Engine** Logistics
- **🚨 Evidence** The Phase B integration suite created a flat-price shipping
  option against `ubid-carrier_jt-ph` — a provider whose adapter **does not
  exist** — and Medusa returned **201**. A flat-price option is created without
  the provider's `validateOption` ever being consulted, so the marketplace would
  have sold shipping backed by a carrier that cannot be reached.
- **Why it matters** This is precisely the hole F-34 was opened to close, and
  registering the provider did not close it. Found by running the path, not by
  reading the code — the provider's refusal methods all worked exactly as
  written and were simply never called.
- **✅ Closed** `refuseUnreachableCarrierOption`, a middleware on
  `POST /vendor/shipping-options`, refuses any option whose provider maps to an
  unconnected uBid carrier and states why. It sits at the layer actually on the
  request path; the provider class is not.
- **⚠️ Proven in the unit suite, not the integration suite** — the integration
  runner boots Mercur core with `integration-tests/src` as its source root, so
  **`apps/api` middlewares are not on its request path**. Asserting the refusal
  there would have proven nothing; the integration spec instead records bare
  Medusa's `201` as the documented finding.

---

### F-32 · The catalogue is European demo data wearing a PH storefront  🚨 **OPEN**
- **Status** `DATA REALITY` · **Engine** Supply
- **Evidence** All 5 operational sellers are `currency_code = eur` (Sole
  Society, Kickz Corner, Trailhead Outfitters, Urban Step, Peak & Pace) with
  European warehouses. Buyers have shipped to `de` (138) and `ph` (84).
  PH *is* serviceable — 5 of 40 geo zones are `ph`, one per seller.
- **Why it matters for shipping** A PH carrier lane proven against sellers in
  Berlin and Madrid proves nothing about PH domestic delivery. This is the same
  finding the catalogue lane already carries (footwear-only, seeded), seen from
  the logistics side.
- **⛔ Not repaired here** — recorded so the shipping lane is not mistaken for
  proof of a Philippine supply base.

---

### F-33 · Shipping has never been exercised  🟡 **MOCK PROVEN · REAL CARRIER STILL UNPROVEN**
- **Status** `UNPROVEN PATH` · **Engine** Logistics
- **Evidence** orders 111 · `order_shipping_method` 111 · **fulfillment 0 ·
  return 0**. Every order picked a method; not one was fulfilled. Exactly two
  prices exist — `Express Shipping` at 10 (×69) and at 560 (×42) — all
  `price_type = flat`, all `provider_id = manual_manual`.
- **✅ Mock proven (Phase B)** `http/shipping/vendor/ph-fulfillment-lifecycle.spec.ts`
  drives the REAL application path — vendor stock locations, fulfillment sets, PH
  service zones, shipping options, offers, store cart, cart completion and
  `POST /vendor/orders/:id/fulfillments` — **5/5 passing**. A multi-seller cart
  becomes two independent seller orders; seller A fulfils, books, and tracks
  through to DELIVERED with `delivered_at` stamped; **seller B has zero shipments
  and can still fulfil afterwards**; RTS runs to RETURNED; a seller with no PH
  origin cannot book and **no shipment row is written**.
- **⚠️ MOCK PROVEN ≠ REAL CARRIER PROVEN.** Every carrier interaction is the
  deterministic mock. This is not evidence that a J&T shipment has ever existed.
- **⛔ Still owed** the same lifecycle against a real carrier, and one real
  delivery plus one real return.

---

### F-34 · Carrier registration through Medusa  ✅ **CLOSED — fails closed, proven**
- **Status** `CONFIG` · **Engine** Logistics
- **Evidence** `grep -c fulfillment apps/api/medusa-config.ts` → **0**. The
  default module and its `manual` provider run implicitly.
- **Why it matters** Registering a carrier is a config change — and that same
  change is where a carrier could be accidentally enabled in production. It must
  be gated on credentials and **fail closed when they are absent**, the rule
  already affirmed for the payments callback token.
- **✅ Built (Phase B)** `@medusajs/medusa/fulfillment` registered with the
  upstream `manual` provider (kept — the 111 existing orders used it) plus
  `ubid-carrier` instances. `UbidCarrierFulfillmentService` extends Medusa's
  `AbstractFulfillmentProviderService`, so **Medusa stays the fulfillment
  authority**; there is no parallel uBid fulfillment system.
- **🔑 Registration ≠ enablement.** With no credentialed carrier, validate,
  price, create, cancel and label all raise `CarrierNotConnected`, while
  `getFulfillmentOptions` still answers so an operator can see it is inert.
- **⛔🔑 No production path reaches the mock** — two independent gates in two
  independent places (config omits the provider entirely; `bootstrapCarriers`
  refuses at runtime), and `assertMockNotInProduction` refuses startup outright.
  Only the exact string `'true'` opts in; `1`, `yes` and `TRUE` do not.
- **🚨 Boot-verified, and a near miss.** The first version of the config named
  `@medusajs/fulfillment-manual`, which **resolves from nowhere in this repo** —
  it would have broken the API at boot. Caught before commit; correct specifier
  is `@medusajs/medusa/fulfillment-manual`. `medusa start` on a spare port then
  reported `Server is ready` and served `/health` 200.

### 🚧 F-38 · PHP prices are invented FX  🛑 **LAUNCH BLOCKER**
- **Status** `LAUNCH GATE — owner ruling 2026-12-25` · **Engine** Supply / Comparison
- **Evidence** live-DB probe 2026-12-25: **1,112 PHP prices at exactly `56.0000 ×` their
  USD source, zero variance**; clone stated in `ops/migrations/2026-09-02-php-offer-price-rules.sql`.
- **Success metric** Every PHP price on a buyer-visible surface traces to either a
  seller-entered price or a recorded FX rate carrying its source and date. Today: **~102 of
  ~1,214**.
- **🚨 Evidence** Of the live PHP prices, **1,112 are exactly `56.0000 ×` their USD
  source — a single ratio with zero variance across all 1,112 rows**, which only a
  hardcoded multiplier produces. `ops/migrations/2026-09-02-php-offer-price-rules.sql`
  states the cloning outright: *"Each PHP price was cloned from a USD price"*. Only ~102
  peso prices were ever authored. Price mix: `php` 1,214 · `eur` 1,127 · `usd` 1,113.
- **Contradicts** **ADR-004 ruling 8 — "No invented foreign exchange."**
- **🔑 Contained, and the containment was designed for exactly this.** All 1,112 are
  recorded in `ubid_price_history` as `change_type = BASELINE`, and C-12's
  `substantiateDiscount` refuses a BASELINE as a "was". **So the fabricated numbers
  cannot be laundered into a discount claim.** This is the 🔑🔑 guard in C-12 earning its
  keep on a case it was not written for.
- **⚠️ CORRECTED 2026-12-25 — the containment is narrower than first reported.** The guard
  refuses a BASELINE as a "was"; it does **not** refuse a real change *away from* one. A
  seller who nudges a cloned ₱56× price and then runs a deal produces a **"substantiated"
  discount off invented FX.** My earlier "cannot be laundered" held only while nobody edits
  these prices. **C-9 is the first card that can trip it** (ADR-013 §7).
- **⛔ THE LAUNCH GATE** PHP prices must come from **real seller-set prices, or a real FX
  source with a recorded rate and date. Never a hardcoded multiplier.** uBid does not
  launch with cloned prices on the storefront.
- **⛔ Not an emergency, and no containment ruled** (owner 2026-12-25): the site is not
  live, so these are dev prices. **Delete nothing** — the rows stay as evidence.
- **⛔ No bulk re-pricing.** C-12's recorder is an append-only trigger, so a bulk pass
  would permanently write ~3,454 fabricated `UPDATED` history rows — manufacturing the
  very fake "was" price C-12 exists to prevent. Follow F-32 instead: **add PH supply
  beside the EU demo data; never convert it.**

---

### 🔒 F-39 · Cross-seller writes across the vendor API  ✅ **ALL 15 CLOSED**
- **Status** `PROVEN` · **Engine** Foundation / Security
- **Evidence** `8fdef7c0` (uBid route), `6436894d` (inventory + product writes),
  `8f224fea` (the remaining eleven), `84b3665e` + `b64f779f` (the authorship
  correction), `465cb54d` (the header fallback). Branch
  `fix/variant-shipping-seller-isolation`, **not merged**. 109 vendor-route
  assertions green on 2026-12-25; audit and adversarial review in this directory.
- **Success metric** Zero routes in either vendor tree that write a resource the
  caller does not own, demonstrated by a cross-seller denial test per route.
  Today: **15 of 15**, by 8 mutation controls on the first and per-route
  assertions on the rest.
- **The defect class** a route resolves a *legitimate, authenticated* seller id
  and then fails to check that **the resource it writes belongs to that seller**.
  Not header spoofing: core's `ensureSellerMiddleware` validates `x-seller-id`
  against `seller_member`, so the caller's identity was always sound. What was
  missing is resource ownership.
- **🔑 The recurring tell was asymmetry.** `add` checked and `remove` did not;
  `create` pinned to `:id` and `delete` took a raw array. `remove` was how a
  seller could delist a competitor from the storefront, and the customer-groups
  pair was a cross-seller PII read-back. A pre-existing spec asserted the
  defect — `customer-group.spec.ts` added an unlinked customer and expected
  success — so the suite was green *because* the hole was there.
- **🔑 Authorship is not eligibility, and getting that wrong locked every seller
  out.** `6436894d` matched `created_by` against the seller id; `created_by`
  records whoever authored the change, which through the vendor surface is the
  MEMBER. All 50 seeded products carry a `mem_` author and `product_seller` is
  empty, so every seller got 404 on POST and DELETE for **every product in the
  catalogue**. It failed closed, not open — a lockout, not a hole. The first fix
  widened the match to members; **review proved that wrong** (a member joining a
  second store would carry write access across stores) and it was reverted.
  Ownership is the STORE, never the person; the 50 seeded rows were repaired by
  reversible migration instead.
- **Still open, and named rather than implied** — integration specs for the
  eleven routes are written but **unrun**; they are coverage we do not yet have.

---

### 🔎 F-40 · Claims of delegation that no call path reaches  ▶ **AUDIT LANE OPEN**
- **Status** `AUDIT LANE — owner ruling 2026-12-25` · **Engine** Foundation
- **Evidence** three confirmed instances at open — F-26, F-31, and **C-14** (see below).
- **Success metric** Every "runs through / delegates to / owns" claim in the docs and
  comments either has a proven call path from a real entry point, or is listed here as
  unreachable. Today: **3 found, 0 repaired.**
- **Why it exists** F-26 (a payout pipeline the docs described and the code lacked) and
  F-31 (a provider whose comment claims it delegates booking, and does not) are the same
  defect wearing different clothes: **prose asserting a wiring nobody verified.** Both were
  found by accident, months apart.
- **The lane** find every comment, ADR and doc claim of the form *"runs through …",
  "delegates to …", "owns …"* and **prove each one with a call path from a real entry
  point** — a route, a provider method, a subscriber, a job. List the unreachable ones here.
- **🔑 The method matters more than the list.** A test that imports the function it is
  proving cannot show anything delegates to it. The call path has to start where a request
  actually arrives.
- **🚨 Third instance, found 2026-12-25: C-14 is wired to nothing.** `effectivePriceFor`,
  `displayPriceFor`, `expiredButActiveLists` and `sweepExpiredPriceLists` appear **only in
  their own test file** — no store route, no component, no scheduled job
  (`apps/api/src/jobs/` has no merchandising job; `ubid-payment-sweep.ts` is the
  precedent). The board calls C-14 "BUILT — the technical half of C-9". It is built and
  **unreachable**. Three instances in three different lanes is the argument for this lane.
- **Known entries at open** F-31's provider comment (confirmed unreachable) and ADR-010's
  §10.2 claim. F-18's audit adds a third: **ADR-010 §7's "RTS ⇒ seller notified"** — the
  stock decision is recorded, the seller is not notified **and cannot be**, because the only
  `emit` under `apps/api/src` is the payments webhook.

---

### F-14 · Buyer protection
- **Status** `NOT STARTED` · **Engine** Foundation
- **Evidence** None. No dispute, escrow or guarantee mechanism exists.
- **Depends on** F-9, F-13
- **Objective** "Check uBid before you buy" implies uBid stands behind the purchase.
- **Success metric** Dispute resolution time; repeat purchase after a dispute.
- **Rulings required** All — this is a commercial liability decision.
- **Do not cross** Never advertise protection uBid does not operationally provide.

### F-15 · Fraud / risk · moderation
- **Status** `NOT STARTED` · **Engine** Foundation
- **Evidence** No fraud or risk code anywhere in the repo (grep: 0 hits). No listing moderation beyond import review.
- **Depends on** F-9 (fraud follows money)
- **Objective** Bad actors do not reach buyers.
- **Success metric** Fraud rate below the payment provider's threshold.
- **Rulings required** All.
- **Do not cross** Bargaining is a probing surface — Deal Check's determinism (C-4) is a fraud control, not only a fairness one.

### F-16 · Admin + Seller Center (operator and merchant surfaces)
- **Status** `PROVEN / FROZEN` (Seller Center) · **Engine** Foundation
- **Evidence** `9b58817c`; `/seller` live; admin panel at `/dashboard`.
- **Do not cross** uBid Seller Center branding; build order (F-21).
- **Rulings required** None.

### F-17 · Authentication / authorization
- **Status** `PROVEN / FROZEN` · **Engine** Foundation
- **Evidence** Vendor route ownership enforcement (C-5); `/store/deal-check` and `/vendor/bargaining-mandate` refuse correctly (400 / 401); panels ship `disable:true`.
- **Do not cross** Every vendor route resolves authority from the record's owner, never from the request.
- **Rulings required** None.

### F-18 · Notifications  ✅ **BUILT 2026-12-25**
- **Status** `BUILT` · **Engine** Foundation
- **Design** [`ADR-011`](./ADR-011-notifications.md) (2026-12-25).
- **Reconciled 2026-12-25** built at `bef2259a` (order confirmation on the event that
  actually fires) and corrected at `1b0f2257`. **12 assertions**
  (`ubid-notifications`) + 11 (`modules/ubid-notification`).
- **🔑 Configuring a provider used to send nothing.** Core's subscriber keys
  `order.created`; Mercur emits `order.placed`; `order.created` is emitted nowhere. The
  subscriber is now keyed to the event that fires.
- **🔑 I twice claimed `order.placed` carries an array. It does not.** `emitEventStep`
  fans an array out into one bus message per element, so a two-seller cart delivers two
  single-order messages. Verified in the installed package; both doc comments corrected.
- **🚧 Open** no provider credentials, so nothing is delivered. Fails closed without them.
- **🚨 Not Demand-only — it blocks two FROZEN Comparison baselines.** `ubid-bargain/dealcheck.ts:167-172`
  returns `NO_DEAL` to the buyer while leaving the proposal **OPEN** for a human seller —
  "deliberately indistinguishable from a decline, in body and in timing". There is therefore
  **no in-band channel by which a buyer can ever learn the seller accepted**, and both
  ESCALATE rules are the default state of any seller without a mandate. **C-3, C-4 and C-7
  are frozen and depend on F-18**; this card records `Depends on —`.
- **🚨 Configuring a provider alone sends nothing.** Core's subscriber keys `order.created`;
  Mercur emits `order.placed` with an **array** payload
  (`complete-cart-with-split-orders.ts:574-579`). `order.created` is emitted nowhere.
- **🔑 Cost is lower than feared, but not 1.** `@medusajs/notification-sendgrid@2.18.0` is
  already in `node_modules` — zero new dependencies. But **consent has no artefact anywhere**
  (no column, no UI, no suppression list) and Medusa provides none, and **0 phone numbers
  exist**, so SMS/Viber has no addressee independent of transport.
- **Success metric** A buyer receives an order confirmation for every placed order, and an
  escalated price proposal reaches both parties. Today: **0 notifications against 62 orders.**

### F-18 · Notifications
- **Status** `NOT STARTED (production)` · **Engine** Foundation / Demand enabler
- **Evidence** `notification_provider` = `local` only; **0 notifications ever sent**. No email provider configured.
- **Depends on** —
- **Objective** uBid can contact a buyer or a seller.
- **Success metric** Order confirmation reliably delivered.
- **Rulings required** Provider; consent; frequency policy.
- **Do not cross** Consent first, always.
- **Note** **Blocks D-1, D-6, D-7, D-9 — four of the ten Demand items.** No demand loop can close without it. It is also required for ordinary commerce: today a buyer receives no order confirmation.

### F-19 · Analytics
- **Status** `NOT STARTED` · **Engine** Foundation
- **Evidence** No analytics integration in the app.
- **Depends on** —
- **Objective** Know why a shopper opened uBid and what they did.
- **Success metric** Every roadmap success metric in this document becomes measurable. **Most of them currently are not.**
- **Rulings required** Tooling; privacy position.
- **Do not cross** Do not prioritize by intuition once measurement is available.
- **Note** This item is a precondition for the prioritization in §6 being anything better than judgement.

### F-20 · Observability
- **Status** `NOT STARTED` · **Engine** Foundation
- **Evidence** No Sentry; no error tracking; `instrumentation.ts` present but unconfigured. Machine reports 97% memory, 79% swap and a pending restart.
- **Objective** Know that uBid is broken before a buyer tells you.
- **Success metric** Mean time to detection.
- **Rulings required** Tooling.
- **Do not cross** —

### F-21 · Build & deployment integrity
- **Status** `PROVEN / FROZEN (as documented invariants)` · **Engine** Foundation
- **Evidence** Both freeze records.
- **Do not cross**
  - `/seller` is served from `apps/vendor/dist`. **`packages/vendor` builds first.** `bun run build` there may OOM during declaration generation: `tsup` can complete while `generate:targets` does not. **Verify `packages/vendor/dist/extension-targets.js` exists before trusting any app build.**
  - `packages/core` ships from `.medusa/server`, **not `src`** — rebuild or the fix never ships.
  - `/ubid/` must stay proxied to the API or OAuth and webhooks 404.
  - Cloudflare is orange-cloud + Full: the origin must answer on :443 or the site returns 521.
- **Rulings required** None.

### F-22 · Durability of the uBid build itself  ✅ **CLOSED**
- **Status** `CLOSED` · **Engine** Foundation
- **Record** [`PRESERVATION.md`](./PRESERVATION.md) — artifacts, hashes, how each was verified, and the two limitations that remain.
- **Objective** The frozen baselines survive the loss of one machine.
- **Success metric** A restore from off-box, verified by hash, that compiles. **Met.**
- **Evidence**
  - **Source** — `github.com/surgechain/ubid` (private): 2 branches, 156 tags, 166 refs. Verified by cloning **back from GitHub**: HEAD `bab42dbd`, **28/28** uBid commits, all 28 frozen baselines resolve, `git fsck` clean, and the cloned tree `1b051b7954cbbd33…` is **byte-identical to the live working tree**. No history was rewritten.
  - **Database** — encrypted off-box (`24b0d092…`), decrypted on a second machine to the recorded plaintext hash (`13a120d9…`), restored into a cluster built by `initdb`, and compared to live: **identical, 0 differences** across 215 tables, 45 sellers, 107 products, the 13 canonical departments, 3 460 prices, 111 orders, content checksums, and the whole schema shape. The comparison was itself controlled — a 1-unit price change turned it red.
  - **Media** — `static/` 66 files / 81 901 537 bytes, encrypted, restored off-box, **66/66** matched against the per-file manifest.
  - **Build** — `bun install` + **12/12 workspace packages** from the restore alone, including `packages/core/.medusa/server` (1 945 files) and `packages/vendor/dist/extension-targets.js`.
- **Tooling** `ops/backup/ubid-{backup,db-backup,media-backup,restore}.sh`. Only the **public** half of the preservation key is on the server, so it can make a backup it cannot itself read — verified, not assumed.
- **Rulings received** uBid's remote is the private `surgechain/ubid`; database and media may go off-box **encrypted**. Both were open on this card and are now answered.
- **🚨 Two traps worth carrying forward**
  1. **A PAT can never push this repo.** Upstream Mercur ships six `.github/workflows/` files and 25 commits touch them, so GitHub rejects any token without `workflow` permission — retrying the token cannot help. An **SSH deploy key is exempt**; that is what completed the push.
  2. **The panel packages die in the dts step**, `ERR_WORKER_OUT_OF_MEMORY`, *after* the ESM bundle reports success — so the log looks green while `extension-targets.js` is silently never written. `NODE_OPTIONS=--max-old-space-size=6144`; admin's dts takes ~393 s.
- **Still exposed (named, not hidden)**
  - 🚨 The backup **private key exists in one place only** (`~/.ubid-backup-gnupg` off-box). Lose it and the encrypted database and media are unrecoverable. Needs a second custody location.
  - `.env` values remain off-box by ruling — key names and hashes are recorded, values are not.
  - Both copies are online hosts; this survives a disk, not a credential compromise across both.

### F-23 · Mobile / responsive experience
- **Status** `BUILT — UNVERIFIED` · **Engine** Foundation
- **Evidence** Storefront is Tailwind-responsive by construction; **no acceptance run covers mobile**, and the PH market is mobile-first.
- **Objective** The primary device works.
- **Success metric** Mobile conversion at parity with desktop.
- **Rulings required** Whether a mobile app is ever in scope.
- **Do not cross** —

### F-24 · Security
- **Status** `BUILT / partially proven` · **Engine** Foundation
- **Evidence** `69397e1a` — "the browser can no longer name its own price"; tenancy enforcement (F-7, F-17). No security review of the uBid surface as a whole.
- **Objective** Nothing client-supplied is ever trusted for money or authority.
- **Success metric** A security pass over the uBid-specific routes with findings closed.
- **Rulings required** Whether a formal review is scheduled before real payments (F-9).
- **Do not cross** Price, authority and identity are resolved server-side from the record, never from the request.

### 🔒 PHASE 1 FINANCIAL-CORE BASELINE — FROZEN AT `f83e9e7d`

Payments, bargaining, SellerOffers and seller balances now intersect. This
commit is the baseline they intersect *on*, and a provider integration must not
quietly move it.

**Frozen surface** — `ops/migrations/2026-09-04-ubid-ledger.sql`,
`apps/api/src/lib/ubid-ledger/`, `packages/core/src/api/vendor/payments/`
(refund-authority, capture-authority, validators, both routes).

**Proven at freeze** — 63/63 unit assertions across 8 suites, 45/45 money
integration assertions across 7 suites, and **9/9 mutation controls killed**, so
the guards are what make the tests pass rather than the tests passing anyway.
PHP 10,000 reconciles to A ₱5,400 / B ₱3,600 / commission ₱1,000 with a zero
remainder, and ledger UPDATE and DELETE both raise.

**⛔ The invariants a provider integration may not weaken**
1. A seller never captures a shared payment.
2. A seller refunds only within their own economic allocation.
3. Balance is derived from entries; there is no settable balance.
4. Idempotency is a DDL constraint, never an application check.
5. Money is signed integer minor units end to end.
6. Attribution comes from order economics, never from provider capture rows.
7. A refund after payout is a compensating debit, never a rewrite.

**Changing any of the above requires a ruling, not a refactor.** If a provider
integration appears to need one relaxed, that is a finding about the provider or
the integration design — report it rather than loosening the core.

### 📍 Stage 1 Payments — CURRENT STOP POINT

The lane is **waiting at the Xendit sandbox boundary**, not stalled and not
closed. Every step that can be proven without provider credentials is done.

| Commit | What it added | State |
|---|---|---|
| `f83e9e7d` | Financial core — ledger, allocation, refund/capture/payout authority | 🔒 **FROZEN BASELINE** |
| `c9df9da3` | Provider-event infrastructure — inbox, signature verification, webhook, posting worker, reconciliation | ✅ accepted |
| `d223b281` | Production allocation loader + the real posting trigger | ✅ accepted |
| `5e17eadb` | Seller provider/KYC eligibility, Xendit adapter boundary, F-26 closed | ✅ accepted — **named by the owner as the credential-independent checkpoint** |
| `231fcfbd` | Configurable payout hold (`UBID_PAYOUT_HOLD_HOURS`) + owner rulings recorded | ✅ **current tip** |

**On the checkpoint name:** the owner's direction named `5e17eadb`. The tip is
`231fcfbd`, one commit later — it implements the payout hold, which had *already
been ruled configurable* but was **not implemented at the time `5e17eadb` was
reported as "credential-independent work exhausted."** That report was wrong on
that point; every capture landed immediately `AVAILABLE`. `231fcfbd` is
therefore the state to preserve, and it is a superset of `5e17eadb`, not a
divergence from it.

**Cumulative evidence at the stop point** — 160 unit assertions across 14
suites, **42/42 mutation controls killed** with none surviving, 0 new lint
errors, all three ledger tables present in production with **0 rows**. No
provider connected; no money has moved.

**⛔ Blocked on, and only on:**
1. Xendit sandbox/test account with xenPlatform (managed sub-accounts) enabled
2. `XENDIT_SECRET_KEY` + `XENDIT_CALLBACK_TOKEN`
3. Webhook registered at `https://ubid.surgechain.io/ubid/payments/webhook/xendit`
4. Optionally `XENDIT_SPLIT_RULE_ID`, once the production commission rate is ruled

**Not a blocker:** network egress to Xendit works. An earlier report of a `403`
from `api.xendit.co` was a misread — `GET /` has no route, so Cloudflare refuses
it; a real path (`/balance`) returns `401`, which is the request arriving and
being asked for credentials.

**▶ Lane change 2026-09-04:** the owner ruled that the parked Xendit proof does
not block roadmap work independent of live payments. **Philippine Shipping &
Fulfillment (F-13 / ADR-010) is now the active lane.** Payments stays parked
here at `ae0a087a` and is not to be discussed further until Xendit access
exists.

**⛔ While waiting:** do not add marketplace
features, do not redesign payments, and do not repair unrelated historical
findings (see F-27/F-28/F-29 and the audit note in §4). Stage 1 Payments is
**NOT CLOSED** — there is no end-to-end money proof yet.

### ⚖️ Stage 1 Payments — owner rulings on record

Recorded here because three of them were previously listed as "still owed" in a
closeout report. They were not; they had been ruled. The open one is named
precisely so it is not lost among the settled ones.

| question | ruling |
|---|---|
| **Provider** | **Xendit primary** for the sandbox/proof lane; PayMongo fallback. Sandbox/test implementation only. |
| **Custody** | Provider holds and routes merchant funds through sub-accounts where possible; uBid keeps the authoritative ledger regardless. |
| **Capture authority** | Platform-side. A seller never captures a shared payment (F-25). |
| **Chargebacks** | **Debit the responsible seller first.** If the seller has already been paid, write compensating ledger entries rather than rewriting history — the balance may go negative and future earnings offset it. |
| **Hold period** | **Configurable**, `UBID_PAYOUT_HOLD_HOURS`, default 0. Implemented as a timestamp on the entry, so a change never retroactively re-holds money already released. |
| **BSP / OPS** | An owner and legal **pre-production gate**. It does **not** block sandbox engineering. |
| **Commission** | 10% is **test-only**, for sandbox proofs. |
| ⛔ **Production commission rate** | **STILL OPEN — the one commercial ruling outstanding.** uBid earns 0% until it is made. |

🔑 The chargeback ruling is already what the code does: a `CHARGEBACK` entry
debits the named seller and is permitted to drive the balance negative, because
absorbing it silently would create platform money out of nothing.

### The money-authority separation  🔒 **GOVERNING PRINCIPLE**

Five lines, and every payment decision in uBid is checked against them. They are
recorded here because each one was learned from a defect, not from a design
session.

| | authority |
|---|---|
| **Buyer payment** | uBid / platform. A seller never captures a shared payment. |
| **Seller economic ownership** | the ledger. Not the provider, not the order total, not a dashboard. |
| **Seller refund authority** | only their own economic allocation. |
| **Seller payout entitlement** | derived from their ledger balance. |
| **The provider** | moves money. It does not define our accounting truth. |

The last line is the one that pays for the other four. A provider tells us money
moved; it cannot tell us whose it was, because it never saw the split. The
moment we let a provider's dashboard be the answer to "what do we owe this
seller", we lose the ability to notice that it is wrong.

### F-25 · Vendor capture authority on a shared payment  ✅ **RULED — CLOSED**
- **Status** `CLOSED` · **Engine** Money
- **Owner ruling** Seller-triggered capture of a shared marketplace payment is
  **not permitted**. Capture authority is platform payment orchestration.
- **What was wrong** `POST /vendor/payments/:id/capture` used the old
  `validateSellerPayment` guard — which only checks the caller owns *one of the
  shared cart's orders* — with `amount: z.number().optional()`. One seller could
  capture a whole multi-seller cart, including another seller's portion.
- **Fix** The route no longer captures anything. It refuses with an explanation
  rather than 404ing, so an integrator learns *why* instead of concluding the
  endpoint is missing.
- **🔑 Why the amount was not simply capped** The provider operation captures the
  SHARED payment. A capped amount would still be one seller causing the whole
  cart's money to move — a smaller number applied to somebody else's payment.
  Capping would have made the endpoint look scoped while leaving the authority
  defect entirely intact.
- **Platform capture is unchanged** via `POST /admin/payments/:id/capture` and
  the webhook-driven `processPaymentWorkflow`.
- **Deferred, not refused** If partial provider capture is ever proven to map
  onto seller-specific economic ownership, that is a separate design.

### F-26 · The docs described a payout pipeline that did not exist  ✅ **CLOSED**
- **Status** `DOCUMENTATION DEFECT` · **Engine** Money
- **Evidence** `docs/PRODUCT.md` and `docs/ARCHITECTURE.md` both describe a
  capture-check job every 15 minutes, a daily payout job at 1 AM UTC, and a
  `payout.requested` event with a subscriber. None of it exists: there is no
  `jobs` directory in `packages/core/src`, no such event, and
  `createPayoutWorkflow` has **zero production callers** — every reference is in
  `integration-tests/`. All payout API routes are `GET`.
- **Why it matters** A reader planning payouts would reasonably believe the
  pipeline is built and only needs a provider. It is not built.
- **Resolution (ADR-009 §6)** The documented jobs are **not** what gets built.
  Capture posting is **event-driven** from a verified provider webhook; a
  15-minute poll would be slower, would duplicate what the webhook already
  reports, and would invite the double-posting the idempotency keys exist to
  prevent. What is genuinely needed is a **reconciliation sweep** — for a
  different reason than the old job: Xendit stops retrying after 24 hours and
  **never retries an event it marked Timeout**, so the sweep is a safety net
  over a push pipeline, not the pipeline itself. Payout cadence is a business
  decision, not a 1 AM cron.
- **Closed** The real trigger shipped (`c9df9da3`, `d223b281`), so the docs were
  corrected to describe it rather than the reverse. `PRODUCT.md` and
  `ARCHITECTURE.md` now carry **0** occurrences of "capture-check",
  "1 AM UTC" or "payout.requested" — verified by grep, not by reading.
- **What they say now** Posting is event-driven from a verified provider
  webhook; `ubid-payment-sweep` is a reconciliation safety net, not a capture
  poll; payout amounts come from ledger balance and are gated on provider
  onboarding/KYC. Upstream Mercur's `payout` module and Stripe Connect provider
  remain in the tree and are noted as **not wired into the uBid API**, which was
  the other half of what made the old text misleading.
- **🔑 The lesson worth keeping** The fix was to change the documentation, not to
  build the jobs it described. Implementing a 15-minute capture poll would have
  duplicated what the webhook already reports and invited the double-posting the
  idempotency keys exist to prevent — building the wrong system to satisfy a
  sentence.

---

### F-27 · Add-to-cart returned 500 on `calculated_amount`  ⚠️ **OPEN — pre-launch regression item**
- **Status** `HISTORICAL — NOT REPRODUCED SINCE` · **Engine** Checkout
- **Evidence** `/var/log/mercur-api.log`, read-only audit 2026-09-04 07:1x UTC.
  Two `level:error` entries, message
  `Cannot read properties of undefined (reading 'calculated_amount')`, each
  paired with a `status:500` on `POST /store/carts/{id}/line-items`:
  - `cart_01M1MRHNF7PJHW6M39GJ07EF77` — **2026-09-03 23:09:31 UTC**
  - `cart_01M1MSHDHARBJFYD8MW00EEH6T` — **2026-09-03 23:26:51 UTC**

  These are the **most recent application errors in the file**. Separately,
  `nginx/ubid.access.log` shows three carts each rejecting `line-items` with
  `400` seven times (`…9SP39Q`, `…3FWWF1`, `…J6EQM2`) — a different status, but
  the same endpoint, so it is recorded here rather than assumed unrelated.
- **Why it matters** Add-to-cart is the narrowest point in the funnel: a buyer
  who cannot add an item never reaches payment, so no amount of proven payment
  machinery is reachable behind it. `calculated_amount` is a **priced** field,
  which puts this in the neighbourhood of the price-list/promotion path that
  Deal Check and Flash Deals both write to — an undefined price object, not an
  arithmetic fault.
- **Not repaired now, deliberately** No occurrence in the ~8 hours before the
  audit, and Stage 1 Payments is the authorized lane. Repairing an unreproduced
  historical checkout fault would be scope expansion, and a fix with no failing
  case to prove it is a guess.
- **Owed before launch** A regression check that reproduces the failing
  add-to-cart shape (most likely a variant whose price object is absent for the
  cart's region/currency) and a test that fails without the fix. ⛔ Do not
  attempt this inside the payments lane.

---

### F-28 · `POST /vendor/payout-accounts` returned 500  📌 **RECORDED — not on the Xendit path**
- **Status** `HISTORICAL · UPSTREAM PATH` · **Engine** Money
- **Evidence** `/var/log/mercur-api.log`, one `level:error` at
  **2026-09-02 12:13:37 UTC**:
  `Value for PayoutAccount.data is required, 'undefined' found`, entity
  `PayoutAccount { id: 'pacc_01M1H0KZGGB8TEP81MM…K', status: 'pending', … }`,
  paired with `status:500` on `POST /vendor/payout-accounts`.
- **What it is** Upstream Mercur's own `payout` module — the same one F-26
  established is **not wired into the uBid API** (`createPayoutWorkflow` has
  zero production callers; every reference is in `integration-tests/`). The
  failure is that the module requires a provider-supplied `data` blob that
  nothing populates, because no payout provider is connected.
- **⛔ Ruling — do not repair** ADR-009's architecture does not route seller
  payouts through this module. uBid's payout authority is the frozen ledger
  (`payout.ts`, balance-bounded, hold placed before transfer) gated by
  `ubid_seller_provider_account` eligibility, with the provider performing the
  transfer. Fixing `PayoutAccount.data` would harden a path we intend not to
  use, and would leave two payout mechanisms in the tree — the exact ambiguity
  the money-authority separation exists to prevent.
- **Reopen only if** the final Xendit implementation turns out to depend on
  upstream `PayoutAccount` records. It currently does not.

---

### F-29 · Storefront runs `next start` against an `output: standalone` build  ✅ **CLOSED — and it had already caused an outage**
- **Status** `CLOSED 2026-12-25` · **Engine** Ops
- **Evidence** `/var/log/mercur-storefront.err.log` (last written
  **2026-09-04 00:14 UTC**, stale — the storefront has logged nothing since):
  - `⚠ "next start" does not work with "output: standalone" configuration.`
    `Use "node .next/standalone/server.js" instead.`
  - `⚠ Next.js inferred your workspace root … We detected multiple lockfiles`
    — `/home/administrator/bun.lock` selected over `/home/administrator/mercur/bun.lock`.
  - One `⨯ [TypeError: fetch failed] … code: 'ETIMEDOUT'`.
- **Why it matters** The service is running, so this is not an outage. But the
  build mode and the start command disagree, which means what production serves
  is not what the standalone build produced — a class of defect that stays
  invisible until a deploy behaves differently from a local run. The
  lockfile-root ambiguity is the same hazard one level down: a stray lockfile in
  `$HOME` silently redefines the workspace root for tracing.
- **🚨 It stopped being hygiene.** `mercur-storefront.service` exited **0** at
  **2026-12-24 21:04:36 UTC** and `Restart=on-failure` does not restart a clean
  exit, so the storefront stayed dead. `ubid.surgechain.io` served **502 to every
  buyer page for 7h 40m** until it was found on 2026-12-25. The API, nginx and
  Postgres were healthy throughout — only the storefront was gone. Recorded as
  hygiene on 2026-09-04; the warning was the whole defect.
- **🔑 Three faults, not one.** The warning named only the first.
  1. `next start` against an `output: standalone` build.
  2. **The standalone bundle was never runnable.** The stray `~/bun.lock`
     redefined the workspace root, so the bundle was emitted at
     `.next/standalone/`**`mercur`**`/apps/storefront/server.js` with
     `$HOME`'s `package.json` (`playwright` only) at its root. Running it as the
     warning advised would have failed on the path alone.
  3. **`.next/static` and `public/` were never copied in.** `next build` does not
     copy them — the deploy step must, and there was no deploy step. The bundle
     would have booted and served every page with no CSS, no JS and no images.
- **✅ Fixed** `outputFileTracingRoot` pinned to the monorepo root in
  `apps/storefront/next.config.ts`, so no stray lockfile can move the trace root
  again; `ops/storefront-deploy.sh` assembles `static`, `public` and `.env` into
  the bundle and **refuses with a diagnostic** if `server.js` is at the wrong
  path; the unit runs `node server.js` from the bundle with **`Restart=always`**.
- **Evidence** Rebuilt clean — no `next start` warning, no lockfile warning,
  `server.js` at `.next/standalone/apps/storefront/`, monorepo `package.json` at
  the bundle root. Through nginx on the live domain: `/ph` 200 (525,934 bytes),
  `/ph/best-deals` 200 with **38 products from the live API**, `/ph/categories`
  200, `/ph/stores` 200, CSS 200, JS chunks 200, `public/` asset 200, `/health`
  200, `/seller` 301. **`SIGTERM` to the main PID — the exact 2026-12-24 failure
  — now returns `active` with a new PID and 200 within 10s.**
- **🔑 A second, older defect surfaced while proving the first.** `/` redirected
  to **`https://localhost:3000/ph`**: the locale middleware built its redirect
  from `request.nextUrl.origin`, which behind nginx is the *internal* origin.
  Every visitor who typed the bare domain was sent to a host that does not exist
  off this machine. It is **not a regression from this work** — `src/middleware.ts`
  was last touched **2026-07-27 (`8840e12a`)** and the status code was always a
  correct-looking `307`, which is why six weeks of audits never caught it; only
  the `Location` header was wrong. Now derived from the proxy headers nginx
  already sets, and `/` → `https://ubid.surgechain.io/ph` → 200.
- **⚠️ Note for the next deploy** the running build is newer than the
  2026-09-04 00:12 one it replaced — it includes `a2489d06`, `6c8ca814`,
  `cbdce152` and `4be1dc3c`. Those four are API-side, so the storefront is
  unaffected in substance, but production is no longer serving a three-month-old
  bundle.
- **⛔ Still owed** the stray `~/bun.lock`, `~/package.json` and
  `~/node_modules/playwright` are **left in place** — the home-directory `.mjs`
  screenshot scripts import from them. Pinning the trace root makes them
  harmless to the build; relocating them is still worth doing, and is now
  cosmetic rather than load-bearing.

---

### Audit note · what was deliberately NOT recorded
The same read-only log audit (2026-09-04) surfaced several things that are
**not defects and must not become work items**, written down so they are not
rediscovered and investigated a second time:
- **6,303 × `401` on `/store/customers/me`** — the storefront's logged-in check
  on every page for anonymous visitors. Expected, not an error. Chatty (29% of
  all requests), and that is all.
- **9 × `502`, all within 00:46:34–00:46:40 UTC on 2026-09-04** — the six
  seconds of the API restart. No persistent 502 condition exists.
- **895 × `404`** — internet background scanning: `/.git/config`,
  `/owa/auth/logon.aspx`, `/dana-na/`, `/global-protect/login.esp`,
  `wp-content` probes, and one `CONNECT /CSCOSSLC/tunnel` proxy-abuse attempt,
  refused. One genuine app 404 (`/vendor/bargaining-mandate` ×3).
- **nginx `[crit] SSL_do_handshake() failed … bad key share`** — clients
  offering unsupported key shares. Not a certificate fault.
- **179 × `Error starting server: Cannot find module '@medusajs/core-flows'`**
  and 5 × `Cannot find module …/ubid-shopify/sync` — a startup crash loop that
  **stopped at 2026-09-03 02:49 UTC** and import-commit failures that stopped
  2026-09-03 13:03 UTC, both from the Shopify lane's build/ship boundary already
  recorded in that lane. Not reopened here.
- **224 warnings** are one line: `[Workflow-engine-redis] url is deprecated`.

**State at audit:** last hour 20 requests — 12 × 401, 6 × 200, 2 × 301, **zero
errors**; last application error 2026-09-03 23:26 UTC. Nothing in the logs
justifies changing the roadmap.

---

# 5. Phase dependency map

```
                                   F-22 durability  (protects everything already frozen)
                                        │
  FOUNDATION MONEY RAILS                ▼
  F-9 payments ──► F-10 payouts ──► F-14 buyer protection ──► F-15 fraud/risk
      │                                        ▲
      └──► F-6 checkout (built, unusable) ─────┘
      │
      └──► F-12 reviews (schema only, needs real orders)
      └──► F-13 logistics (manual only, never exercised)

  SUPPLY
  S-1 canonical product ─┬─► S-2 taxonomy ─┬─► S-4 CSV import ─► S-5 import review
                         │                 └─► S-7 Shopify 2A ─► S-8 2B ─► S-9 Woo ─► S-10 Shopee
                         └─► S-3 SellerOffer
  S-6 matcher (design not in repo) ──► S-11 AI Store Scan
  S-13 catalogue breadth ◄── needs sellers ── S-12 uBid Essentials (commercial program)
                                                    │
                                                    └─ requires F-9, F-13

  COMPARISON  (everything below is DONE except C-8/C-9/C-10/C-12/C-13)
  C-2 pricing isolation ─► C-3 PriceProposal ─► C-4 bargaining engine ─► C-7 buyer surface
                                                     ▲
                                              C-5 mandate ─► C-6 Seller Center ─► C-8 store default
  C-12 price history recorder ──► C-9 Flash Deals ──► D-7 price-drop alerts
  C-10 ADR-007 cross-seller ◄── worthless without ── S-13 catalogue breadth
  C-11 best-deals surface   ◄── same dependency ────┘

  DEMAND  (nothing designed)
  F-18 notifications ──┬──► D-6 alerts/watchlists
                       ├──► D-7 price-drop alerts  (also needs C-12)
                       ├──► D-1 Wanted             (sellers must be reachable)
                       └──► D-9 saved searches     (also needs F-11 search)
  F-11 search ─────────┬──► D-2 Copilot
                       └──► D-9 saved searches
  F-19 analytics ──────┬──► D-3 personalized discovery
                       └──► every success metric in this document
  D-1 Wanted ──► D-10 demand aggregation ──► feeds S-12/S-13 sourcing
```

**Three dependency facts worth reading twice.**

1. **F-9 gates the value of all of Comparison.** Deal Check, PriceProposal and Flash Deals
   negotiate prices that cannot currently be paid with real money.
2. **F-18 gates four of ten Demand items** — and uBid cannot send an order confirmation today.
3. **C-12 is cheap, unstarted, and irreversible.** Price history cannot be back-filled;
   both Flash Deals (C-9) and price-drop alerts (D-7) depend on it.

---

# 6. Where the holes are

### 6.1 Engine balance

> 🚨 **AUDITED 2026-12-25 — this table was wrong, and §7 is computed from it.**
> It accounted for **61 of 78 items**. It omitted **C-14** and **F-13 plus all of
> F-25…F-40** — the entire logistics lane, the FX launch gate and the authorization
> lane. It counted **C-12 as "not started"** while three other sections record it
> running in production, and listed **F-22 durability as "not started"** while its own
> card, §6.3 and §7 all say CLOSED.
>
> **Why this is the most serious defect on the board.** §6.2 answers the board's central
> strategic question from these counts, and §7 states its scores are derived "from the
> evidence above". So the one artifact meant to support a prioritization decision was
> computed from a table blind to **every item §6.3 calls a launch blocker**. A reader
> following the board would have prioritized C-12 (already shipped) and F-22 (already
> closed), and would never have seen **F-38, F-39, F-30 or F-31**.
>
> Corrected below. Row 4 is split because F-25…F-40 were opened after the original
> drafting and do not sit cleanly in these buckets; they are listed by state rather than
> forced into a column.

| Engine | Frozen | Built | Designed | Recorded / Not started | Buyer-facing surfaces that are placeholders |
|---|---|---|---|---|---|
| **Supply** (13) | 6 (S-1…S-5, S-7) | **1 (S-6 — built and wired, never run; see ADR-012)** | — | 6 | 0 |
| **Comparison** (14) | 6 (C-2…C-7) | **4 (C-1, C-11, C-12 running, C-14 built-but-unreachable)** | 2 (C-8 parked, C-9 — now ADR-013) | **2** | 2 (`/flash-deals`, `/make-an-offer`) |
| **Demand** (11) | **0** | 2 shells (D-4, D-5) | **0** | 9 | 3 (`/wanted`, `/price-drops`, `/live`) |
| **Foundation** F-1…F-24 | 8 (F-1…F-4, F-7, F-16, F-17, F-21) | 7 (several unproven) | **1 (F-18 — now ADR-011)** | 8 not started, incl. payments, payouts, search, analytics | — |
| **Foundation** F-25…F-40 (16) | — | — | — | — | — |

**Foundation F-25…F-40, by actual state** — the lanes the table above never saw:

| State | Items |
|---|---|
| ✅ Closed | F-25, F-26, F-29, F-34, F-36, F-37 |
| 🔧 Built, data or wiring owed | F-30 (isolation fixed, catalogue data owed), F-35 |
| 🚨 Open blocker | **F-31** (gate unwired), **F-32** (EU catalogue), **F-33** (mock-only) |
| 🛑 Launch blocker | **F-38** (invented FX) |
| 🔒 Security | **F-39** (1 fixed, 14 open upstream) |
| ▶ Lane open | **F-40** (delegation claims) |
| ⚠ Open / recorded | F-27 (add-to-cart 500), F-28 |

**⚠️ §7's prioritization has NOT been recomputed against this correction.** Its ten
candidates predate F-30…F-40 entirely. Treat §7 as stale until it is re-derived — and note
that under amendment rule 2 the new items cannot be scheduled until the success metrics
added on 2026-12-25 are accepted.

### 6.2 Are we overbuilding Comparison while Demand is empty?

**Yes — and the evidence is sharper than a status count.**

- Comparison holds **six frozen baselines and 145 proven assertions**. Demand holds **zero
  designs**, two placeholder shells and five `ComingSoon` pages.
- Comparison's engine is proven on a catalogue of **50 products in 1 of 13 departments**.
  Deal Check answers "can uBid get you a better price on this item"; ADR-007 would answer
  "which seller gives the best price" — on a catalogue where that question is nearly
  always trivial. **The Comparison engine is ahead of the catalogue it compares.**
- Every Comparison outcome ends at a checkout that **cannot take real money** (F-9).
- Meanwhile the buyer-facing storefront already **advertises five demand mechanisms uBid
  has not built**, honestly labelled `soon`.

The imbalance is not that Comparison work was wrong — it is proven, frozen and reusable.
The imbalance is that **the next unit of Comparison work has a lower marginal return than
almost anything in Supply, Demand or Foundation**, because Comparison's constraint is no
longer engineering. It is catalogue breadth and money rails.

### 6.3 The holes, stated plainly

1. **uBid cannot take a payment or pay a seller.** (F-9, F-10)
2. **uBid cannot send a message to anyone.** No order confirmation, and no possible alert loop. (F-18)
3. **The catalogue is one department wide.** 12 of 13 departments are empty. (S-13)
4. **Demand has no design at all** — the weakest engine is also the only one with nothing on the drawing board.
5. **Nothing is measured.** No analytics; most success metrics in this document are currently unmeasurable. (F-19)
6. ~~**The database is still on one disk**~~ — **closed.** Source is on `surgechain/ubid`, database and media are encrypted off-box and restore-verified on a second machine, and the restore compiles. What remains is the backup key's single custody. (F-22, [`PRESERVATION.md`](./PRESERVATION.md))
7. **Two designs exist only in agent memory** — the product matcher (S-6) and Flash Deals (C-9). Both should become ADRs.
8. ~~**Price history is not being recorded**~~ — **closed**, recording since 2026-09-04. (C-12)
9. 🛑 **The peso prices on the storefront are invented FX** — 1,112 rows at a flat 56× the
   USD price. A launch blocker, not a defect to patch. (F-38)
10. 🔒 **14 upstream vendor routes let one seller write another seller's data.** uBid's own
    25 routes are clean; the exposure is inherited. (F-39)
11. 🚨 **The PH shipping lane is wired to nothing** — `bookShipment` has no production
    caller and nothing can mark an address serviceable. (F-31)

**⚠️ Numbering note** F-38–F-40 are assigned here. [`ADR-011`](./ADR-011-notifications.md)
assigns **F-41…F-44** to notification defects; **those four are not yet carded on this board.**

---

# 7. Proposed prioritization — for owner selection, NOT a selection

Scored by `traffic impact × transaction impact × seller impact × strategic differentiation
÷ engineering/commercial cost`, each factor 1–5 from the evidence above. **These scores are
a proposal by Claude, not owner rulings**, and §6.3 item 5 applies: without analytics
(F-19) they are judgement, not measurement.

**Read the two columns separately.** The `#` column is the recommended order. The `Score`
column is the raw formula output. They deliberately disagree — where they do, the reason
is given in the row, and §7's closing note explains why.

| # | Candidate | Traffic | Txn | Seller | Diff. | Cost | Score | Why |
|---|---|---|---|---|---|---|---|---|
| 1 | **F-9 + F-10 — payments & payouts** | 1 | 5 | 5 | 1 | 3 | **8.3** | Nothing else converts to money without it. Not differentiating — that is the point: it is table stakes uBid does not have. |
| 2 | **S-12 + S-13 — Essentials & catalogue breadth** | 5 | 4 | 4 | 5 | 4 | **100** | Highest strategic score on the board. Directly serves "check uBid first" and is the only candidate that generates *habitual* traffic. Cost is commercial, not engineering. |
| 3 | **F-18 — notifications** | 3 | 3 | 3 | 1 | 1 | **27** | Cheap. Unblocks four Demand items and fixes the fact that buyers receive nothing after ordering. |
| 4 | **C-12 — price history recorder** | 1 | 2 | 2 | 3 | 1 | **12** | Very cheap, irreversible if delayed, unblocks C-9 and D-7. |
| 5 | **D-1 — Wanted** | 4 | 3 | 4 | 5 | 4 | **60** | The only Demand item that also produces supply intelligence. Needs F-18 first. |
| 6 | **F-22 — durability** | 1 | 1 | 1 | 1 | 1 | **1** | Score is meaningless here; it is insurance. **CLOSED** — source on a private remote, database + media encrypted off-box and restore-verified, 12/12 packages build from the restore. |
| 7 | **C-9 — Flash Deals** | 3 | 3 | 3 | 3 | 2 | **40.5** | Close to done and genuinely good — but it deepens the strongest engine and needs C-12 plus a commission ruling. |
| 8 | **F-11 — search** | 2 | 2 | 2 | 1 | 3 | **2.7** | Low now at 50 products; rises steeply with S-13. Sequence it *after* catalogue growth, not before. |
| 9 | **F-12 — reviews/reputation** | 2 | 3 | 3 | 2 | 2 | **18** | Trust infrastructure; needs real orders to be worth anything. |
| 10 | **C-10 — ADR-007 cross-seller** | 2 | 3 | 2 | 4 | 5 | **9.6** | Strong long-term differentiation, near-zero value on today's catalogue. **Remains NOT STARTED.** |

**What the ranking says, in one line:** the two highest-value moves are **money rails
(F-9/F-10)** and **catalogue breadth via Essentials (S-12/S-13)** — one Foundation, one
Supply. **The highest-scoring Comparison candidate ranks seventh.**

A note on reading these scores honestly: S-12 and D-1 score highest partly because
"strategic differentiation" rewards things nobody else does, while F-9 scores 1 there
because everyone has payments. That is the formula working as intended — but F-9 is
listed first anyway, because a differentiated marketplace that cannot take money is not
a marketplace. **Ranking is not sequencing.**

---

# 8. Frozen baselines register — do not modify without a ruling

**🔒 Off-box source preservation — 2026-12-25.** Created under owner direction after §0.2
found F-22's remote claim does not hold on this machine.

| | |
|---|---|
| Bundle | `~/ubid-all-20261225.bundle` (`git bundle --all`) |
| Size | 211,650,349 bytes |
| SHA256 | `2391ebd1c046e5f084f540b92afb743f18ab701e4ae10d8650877703d3652348` |
| Contents | 1,104 commits · 200 refs · 3 branches · 194 tags |
| Tip | `8fdef7c0` on `fix/variant-shipping-seller-isolation` |
| `git bundle verify` | exit 0 — "records a complete history" |
| Restore-tested | cloned back to a bare repo; all three branch tips matched; `8fdef7c0` present with its diff |

**🔑 Verify is not restore.** The bundle was proven by cloning it back out, not by trusting
the verify — the same discipline PRESERVATION.md applied when it re-cloned from GitHub
rather than believing a push report. **The bundle predates ADR-011/012/013**; it must be
re-cut before it is treated as a complete snapshot.



| Baseline | Commit | Freeze record | Assertions |
|---|---|---|---|
| uBid Storefront V1 | `aea77356` | approved baseline | — |
| Canonical taxonomy | `0266c8bf` | `ADR-003` | — |
| CSV import baseline | `f55e3b6` | `ADR-002` | — |
| Importer Golden Slice | `e7ec45b`, `afc6577`, `7a945a0` | `ADR-002` | — |
| Pricing isolation | `085caaa3`, `c38dc6b6` | in Phase 2A freeze | — |
| Shopify Phase 2A | `d6c83b30` | `31a954dc` / `PHASE-2A-SHOPIFY-FREEZE.md` | 39/39 |
| PriceProposal V1 | `75115ee8` | in Deal Check freeze | 34/34 |
| Deal Check V1 | `b4c9af63` | `2d8bc003` / `DEAL-CHECK-V1-FREEZE.md` | 28/28 |
| uBid Seller Center | `9b58817c` | `2d8bc003` | 18/18 |
| Marketplace regression | — | both freeze records | 26/26 |

**Total at the current baseline: 145 assertions green.** Catalogue 50 / 1,107 / 250, zero
residual mandates.

**ADR-007 remains `RECORDED, NOT STARTED`.**

---

# 9. Amendment rules

1. A status may only change with an evidence line: a commit, a freeze record, or a
   reproducible probe.
2. Adding an item requires an objective, a success metric and the rulings it needs.
   An item without a success metric cannot be prioritized and should not be scheduled.
3. Promoting `DESIGNED (UNVERIFIED)` to `DESIGNED` requires the design to exist **in this
   repository** as an ADR. ~~Two items are waiting on this: S-6 and C-9.~~ **✅ Both
   discharged 2026-12-25** — [`ADR-012`](./ADR-012-product-matcher.md) (S-6) and
   [`ADR-013`](./ADR-013-flash-deals.md) (C-9). S-6's status was corrected in the same pass:
   the code was built and wired all along; only the design was missing.
4. When a lane freezes, its freeze record links here and this board is updated in the same
   commit — so the two never drift apart again.

---

# 10. Engagement programme (gamification) — Phases 0–11, 2026-12-25

**How to read these cards.** `PROVEN` appears only where a passing test *and* a
recorded non-author review both exist. Where tests pass but no review is on
record, the card says `BUILT` — the code runs and is tested, nobody independent
has checked it. Phases 0–5 come from `~/UBID_GAMIFICATION_PLAN_20261225.md`;
6–8 were set by the owner on 2026-12-25; 9–11 were proposed by this session and
approved in the same message. Counts are from a full `test:unit` run on
2026-12-25, not from commit messages.

🔑 **The whole programme is server-authoritative and reads only real rows.**
There is no column anywhere in the engagement schema for a viewer count, a sold
count or a countdown target. Scarcity is read from inventory, orders and carts,
or it is not shown. An unreadable signal returns `null` and renders nothing —
never `0`, because "0 left" is a lie of a different shape and treating a failed
read as plenty is worse.

### G-0 · Foundations — events, rewards ledger, flags, real scarcity reads
- **Status** `PROVEN` · **Engine** Demand
- **Evidence** `9ce14782`; corrected by `4e1647bd` after review. 30 assertions
  (`ubid-engagement/engagement-db`), against a real database.
- **Success metric** No engagement surface can display a number that did not
  come from a row. Met: proven by a SQL-statement log, not a return value.
- **Built** `ubid_engagement_event`, an append-only rewards ledger, per-feature
  flags (all seven default OFF, fail closed), and the real-data scarcity readers.
- **🔑 UPDATE and DELETE on the ledger raise** — verified against the live
  database by DDL trigger, not by application discipline. The probe row that
  proved it is still there, corrected by a compensating entry rather than
  deleted, because deleting it would have disproved the mechanism.
- **Review found the one that mattered** `soldSince` joined columns that do not
  exist and its `catch` returned `0`, so social proof was permanently zero and
  confident about it. The harness had invented a schema the database does not
  have. Fixed, `catch` now returns `null`, and the harness is built from the live
  schema — restoring the broken join now fails 2 tests.
- **Still needs** nothing to function; its value depends on G-9's event writer.

### G-1 · Scarcity and urgency — badges, countdowns, cart nudges
- **Status** `PROVEN` · **Engine** Demand
- **Evidence** `66a594b5`, `7b641e83`. 72 assertions (scarcity route 22,
  cart-nudges 22, deals 28). Mutations 6/6, 6/6, 10/11 — the survivor is
  deliberate redundancy with `effectivePriceFor`'s own predicate.
- **Success metric** Flags off ⇒ no query runs at all. Met, proven by a SQL log.
- **🔑 A minimum suppresses a true-but-weak number, never invents one.** "1 sold
  this week" sells nothing, so it is hidden — but the figure shown is exactly the
  figure counted. `configInt` accepting 0 would have put "0 sold" on every
  product; the floor is `Math.max(1, …)`.
- **🔑 A price drop is never the cart's arithmetic.** The cart decides only
  whether to *ask*; the claim comes from C-12's substantiated-discount guard, and
  when that refuses, nothing is emitted rather than a softened nudge.
- **Still needs** nothing. Renders nothing today because the catalogue has no
  live deals and no recent orders — which is the rule working.

### G-2 · Rewards — welcome wheel, check-in streak, coupon wallet
- **Status** `PROVEN` · **Engine** Demand
- **Evidence** `e424e2c2`, `75da957a`, `f2f22ef0`, `3954c698`. 100 assertions
  (rewards-db 20, fraud-db 34, coupons 46).
- **Success metric** No outcome decided by a client; no purchase can buy a spin.
  Met structurally — there is no `order_id`, no minimum-spend and no payment
  reference anywhere on a spin.
- **🔑 Published odds are enforced by DDL.** A wheel whose prize weights do not
  total 1,000,000 ppm cannot be activated; verified against the live database,
  which refused an edit leaving 900,000. Every spin records the roll *and the
  odds as they stood*, because without that snapshot "the odds were different
  then" is unfalsifiable.
- **🔑 One spin per account per period is a unique index, not a code check** —
  the check loses a race, the index does not. The streak day is derived
  server-side; a client-supplied day is a request to be paid day 7 forever.
- **🔑 The overdraw guard is proven, and my first two attempts did not prove it.**
  They were sequential tests wearing concurrent clothing. The barrier pattern
  fixes it: five racers spend 400 against a balance funding two — **exactly 2
  granted with the lock, 4 without**, with the naive check-then-insert run
  through the same barrier as a control asserted to over-grant. That control is
  the load-bearing part.
- **Still needs** coupon issuance needs an email provider; Philippine consumer
  and promotion law for prize wheels has **not** been researched.

### G-3 · Engagement loops — missions, referral, alerts, trending
- **Status** `PROVEN` · **Engine** Demand
- **Evidence** `abb4ae9f`, `e05572bf`, `77e81b12`. 151 assertions (missions 38,
  trending 45, alerts 33, referral 35).
- **Success metric** A reward is paid only for an outcome that actually
  occurred. Met: referral pays on **first delivered order**, not signup.
- **🔑 Two of these shipped dead and green.** Missions bound `:cap` in SQL and
  omitted it from the binds, so `cap_minor` was NULL and every claim violated the
  constraint. Trending carried a *copy* of G-0's broken order join. Both were
  caught by tests written against the live schema; the trending one by an
  assertion that the shelf and the badge must agree.
- **🔑 `referral`'s missing `created_at` failed OPEN** — making every order a
  first order. Found by mutation in G-9, not by review.
- **Still needs** nothing to function; alerts could not reach anyone until G-10.

### G-4 · Growth mechanics — group buy, deal calendar, notify-me
- **Status** `BUILT` · **Engine** Demand
- **Evidence** `da846f51`, `3283ed5c`. 117 assertions (group buy 55, calendar 62).
  No non-author review on record — hence `BUILT`, not `PROVEN`.
- **Success metric** No money moves on an unproven promise. Met: nothing is
  captured, obligations are real rows, and payable cash is **0**.
- **🔑 `dischargeObligation` always throws `RefundNotPayable`, by design.** Group
  buy takes payment before the outcome is known, the seller money core is frozen
  and payments are parked — so the state machine and the refund *obligation*
  record exist, and a faked capture is the one thing it refuses. What cannot be
  proven without a provider is named rather than implied.
- **Still needs** Xendit, before a single peso can change hands here.

### G-5 · Measurement — funnel, reward cost, server-side A/B
- **Status** `BUILT` · **Engine** Foundation
- **Evidence** `28703ac5`. 51 assertions. Admin-only: funnel counts and reward
  costs are uBid's commercial data. No non-author review on record.
- **Success metric** `UNMEASURABLE` and `0` are never confused. Met, and tested
  in **both** directions: never-recorded reports `UNMEASURABLE`, recorded-but-none
  reports a real `MEASURED 0`.
- **🔑 Its most valuable output was a finding, not a feature.** Building it
  proved `ubid_engagement_event` had **no writer at all** — the sixth
  "built and reachable from nothing" defect of the day, and mine. Missions and
  trending had been reported as working all afternoon; their tests pass because
  they seed events directly. Fixed in G-9.
- **Still needs** sessions are marked unmeasurable *with the reason*: no column
  joins `session_ref` to a customer, cart or order.

### G-6 · Buyers can see it — storefront surfaces
- **Status** `BUILT` · **Engine** Demand
- **Evidence** `1fd38504`, `18ea314b`, `368f63db`. Verified over HTTP, not by
  unit test: `/ph/rewards/spin` serves published odds 50/30/15/5 summing to 100.
- **Success metric** A buyer can reach the wheel, check-in, missions and wallet.
  Met.
- **🔑 The build that makes this visible is the one that broke the storefront.**
  `next build` regenerates `.next/standalone` and discards `static/` and
  `public/`; the live process survived only on a **deleted** directory. The
  deploy is now `ops/storefront-deploy.sh` and `ops/storefront-verify.sh` is a
  systemd `ExecStartPre` that **refuses to start a storefront that would render
  unstyled** — proven by mutation: remove `static/`, systemd refuses the unit.
- **Still needs** scarcity labels, countdowns and the ending-soon shelf are wired
  but display nothing, because there is no qualifying data.

### G-7 · Launch blockers — tax, FX, authorization, shipping
- **Status** `BUILT` · **Engine** Foundation
- **Evidence** `846dabf4`, `8a9072bd`, `cd0217ea`, `1cabcc9e`, `8f224fea`,
  `465cb54d`, `aefef66d`, `76ceceeb`, `2f2ac6d6`. 575 assertions (tax 198,
  shipping 243, vendor 109, FX 25).
- **Success metric** Each blocker either closed or reduced to a named owner
  decision. Met for authorization (F-39, closed); the rest are owner decisions.
- **🔑 Turning on any VAT rate today would break the ledger.** Upstream never
  rounds `subtotal`/`tax_total` to the centavo, so `toMinor` raises
  `MoneyPrecisionError` on most orders — ₱99.99 at 12% gives 11.9988. Proven in
  test against the real frozen `money.ts`. The mechanism is built and the
  migration written, and **deliberately applied nowhere**.
- **🔑 The FX gate exists and currently cannot pass.** See F-38.
- **Still needs** owner rulings; see §13.

### G-8 · End-to-end buyer journey
- **Status** `BUILT` · **Engine** Foundation
- **Evidence** `1b0f2257`. Journey spec green **4/4** after the corroboration
  defect was fixed; harness built from the live schema and asserts the invented
  columns do **not** exist, so drift fails loudly.
- **🔑 It cost me a correction.** I had claimed twice that `order.placed`
  carries an array. `emitEventStep` fans an array out into one message per
  element — verified in the installed package. Both doc comments were wrong and
  are corrected.
- **Still needs** it exercises the journey, not payment, which is parked.

### G-9 · Finish Phase 8 honestly — event writer, QC mutation sweep
- **Status** `PROVEN` · **Engine** Foundation
- **Evidence** `6c4ef5f9` (writer), `d0aa3077` (sweep). 51 assertions on the
  events route. **59 mutations: 41 killed, 18 survivors, 8 equivalent**, every
  one confirmed landed by diff *and* in-file grep printed before reading the
  result, aborting on an empty diff. All reverted. The 18 survivors produced 17
  new tests and 2 strengthened.
- **Success metric** Every engagement reader has a test that fails when its
  guard is removed. Met for 18 that did not.
- **🔑 The sweep is why several numbers in this document can be trusted.**
  `displayPriceFor`'s percentage could be re-derived by plain arithmetic and
  every existing case still passed, because every one lands on a whole percent
  (new case 3000→1900 = 36.66%, floor 36 vs round 37). `toMinor` returned 0 for
  null, so a withdrawn price read "₱0". `salesSince` is now asserted against
  `soldSince` so the two readers cannot drift again.
- **🔑 `ADD_TO_CART` is recorded server-side via a workflow hook**, so every path
  is covered rather than one route. `PRODUCT_VIEW` is client-reported and
  rate-limited — **it can be farmed**, and that is stated rather than hidden.

### G-10 · Retention loops that reach someone — alert dispatch
- **Status** `BUILT` · **Engine** Demand
- **Evidence** `3b0fddd6`. 37 assertions (`ubid-alerts/dispatch-db`).
- **Success metric** A built alert actually leaves the building. Mechanism met;
  delivery needs a provider.
- **🔑 It confirmed the sixth unreachable shape**: price-drop, back-in-stock and
  deal-start alerts deduped correctly and **nothing dispatched them**.
- **🔑 Only a known customer is reminded.** `customer_id` is NOT NULL in DDL,
  because this build has no consent artefact of any kind, and a guest address
  given to complete a checkout is not an address uBid may market to. The NOT NULL
  is that refusal expressed in schema.
- **Still needs** an email/SMS provider; nothing is delivered today.

### G-11 · A standing honesty audit
- **Status** `PROVEN` · **Engine** Foundation
- **Evidence** `16c32b97`. 52 assertions. Reviewed. `ops/honesty/check.ts`:
  6 static shapes over 106 files / 8,918 lines, plus a live pass.
- **Success metric** Every buyer-visible number traces to a real row, or the run
  says it could not check. Met — **0 violations, 58 acknowledged, 1
  could-not-check → exit 3.**
- **🔑 Exit 3 outranks exit 1 by design**: a run that did not look cannot report
  a pass *or* a failure. The one unchecked item is real — F-38.
- **🔑 It refuses to lexicon-filter `?? 0`.** A word list decides what a gate
  fails to see, and a narrow one would have missed `Number(rows[0]?.c ?? 0)`. So
  every occurrence fires and a human rules on it; 58 are acknowledged by digest,
  where moving a line keeps the waiver but *editing* it kills it.
- **🔑 It prints its own blind spots on every run**, including the day's lesson
  in its own words: it cannot tell whether a number read honestly is the *right*
  number — `soldSince` read the wrong table and returned a true count of nothing
  while every shape was clean.
- **It caught an in-flight mutation in real time** — a VIOLATION on one run that
  had vanished on the next, with nothing of mine changed between them: the QC
  agent had a mutation applied at that instant. A better demonstration than its
  52 tests.


---

# 10.1 Live commerce — design, 2026-12-25

- **Status** `DESIGNED` · **Engine** Demand / Comparison
- **Design** [`LIVE_COMMERCE_ENGINEERING_PHASE.md`](./LIVE_COMMERCE_ENGINEERING_PHASE.md)
  (owner scope 2026-12-25: live selling, Shopee Live style). **No code.**
- **The governing constraint** the commerce and realtime layers are coded now; the
  video provider is bought later. Phases L0–L4 must be demonstrable against a fake
  provider looping a local file, with **no provider account in existence**; the
  real-provider spike is L5, last.
- **🔑 Three numbers are deliberately blank**: provider price, Manila
  glass-to-glass latency, and the auction's anti-snipe cushion `T_extend`. The
  cushion must exceed the measured **p95** latency, so until L5 measures it the
  auction **refuses to open a lot** rather than default one — the same refusal
  discipline as F-30's measurements and PH VAT's rate.
- **🔑 L4 cannot complete.** Settlement needs Xendit, which is parked. The design
  stops at the credential boundary and refuses to fake a capture, as group buy's
  `RefundNotPayable` already does.
- **What already exists** `/ph/live` is an honest `ComingSoon`; SSE exists for
  messaging but is one-way, so chat needs a separate WebSocket service; `/ph/videos`
  renders product **images** and there is no video playback anywhere in this build.

---

# 10.2 Import tool — design, 2026-12-25

- **Status** `DESIGNED` · **Engine** Supply
- **Design** [`IMPORT_TOOL_ENGINEERING_PHASE.md`](./IMPORT_TOOL_ENGINEERING_PHASE.md).
  **No code.** Official seller APIs with read-only seller OAuth; never scraping;
  CSV/Excel first. Phases I0–I4.
- **🔑 The registry block exists but is NOT installed.**
  `packages/registry/src/product-import-export/` holds 22 files including
  `POST /vendor/products/import` and `GET /vendor/products/export`, and all 15
  paths declared in `registry.json` exist. But `@mercurjs/registry` is
  `private: true`, `apps/api` does not depend on it and `medusa-config.ts` does
  not load it — it is a scaffold to copy in, not a running feature. The route
  returns 401 on the live API, but so does `/vendor/zzz-nonsense`, so that
  response proves nothing either way.
- **🔑 Our own import pipeline has never run** — `ubid_import_job`, `_item`,
  `_event` and `_source` are **0 rows each** — and **0 of 250 live variants
  carry a GTIN**, so the matcher's decisive tier matches nothing. Four more
  sources do not fix either.
- **⚖️ Legal review blocks I2 onward**: whether a competing marketplace may
  ingest and display these listings is UNKNOWN for all four channels.
- **Buy option** a unified connector (API2Cart) is a genuine I3 candidate.
  **Price UNKNOWN** — the vendor publishes none and third-party figures
  disagree ($300–$1,000/mo); data terms and retention UNKNOWN.

---

# 10.3 Innovation backlog — 2026-12-25

- **Status** `RECORDED` · ranking for owner selection, **not a selection**
- **List** [`INNOVATION_BACKLOG.md`](./INNOVATION_BACKLOG.md), seven items ranked
  by fit, effort, dependency and reuse ratio.
- **🔑 The ranking is dominated by the five commercial walls**, so the top of the
  list is deliberately not the highest-value work — it is the highest-value work
  that can be finished. **Preloved with condition grades ranks first**: high PH
  fit, no credential, no legal unknown, and it improves the catalogue instead of
  building on a weak one. **GCash/Maya is the highest value and entirely
  blocked** — both are Xendit channels, so it is one credential from starting.
  **The AI assistant ranks last** because 0 of 250 variants carry a GTIN and
  1,112 of 1,214 peso prices are fabricated.
- **⚖️ UNKNOWN — Philippine prize-promotion permit rules.** Flagged for legal
  review, and it applies to **the welcome wheel already live to buyers**, not
  only to the proposed mini game.
---

# 11. Owner decisions outstanding — the numbers, nothing else

Two items are **not** engineering problems and are recorded here as owner
decisions with the figures needed to make them. All counts are from the
development database on 2026-12-25. Nothing below has been acted on.

## 11.1 F-38 · PHP prices

| What | Count |
|---|---|
| Live PHP price rows | **1,214** |
| …exactly **56.0000×** their USD twin, zero variance | **1,112** |
| …genuinely seller-set, no USD twin (PH supply, 2026-12-25) | **71** |
| …at some other ratio | 31 |
| Orders denominated in PHP | **27** |
| Carts denominated in PHP | **169** |
| `ubid_price_history` rows, **all** `BASELINE` | **3,454** |

- **The containment that exists today.** C-12's `substantiateDiscount` refuses a
  `BASELINE` row as a "was". Every one of the 3,454 is `BASELINE`, so no
  fabricated price can currently become a discount claim. That guard was written
  for a different case and happens to cover this one.
- **Where that containment ends.** A seller who *edits* a cloned 56× price and
  then runs a deal produces a **substantiated** discount off an invented
  reference. The protection holds only while nobody edits those rows.
- **Why no bulk re-pricing.** The history trigger is append-only, so correcting
  1,112 prices in bulk would permanently write 3,454 fabricated `UPDATED` rows —
  manufacturing exactly the fake "was" that C-12 exists to prevent.
- **The decision** where does a peso price come from: a recorded FX source with
  a rate and an observed date, or seller re-entry? The gate
  (`ops/fx/check.ts`, 25 assertions) accepts either and accepts no third answer.
  **A hardcoded multiplier is refused by construction.**

## 11.2 PH VAT

| What | Count |
|---|---|
| Tax regions configured | **7** |
| Tax **rates** configured | **0** |
| Tax region for country `ph` | **0 — none exists** |
| Live orders | **62** |
| Live orders with `tax_total > 0` | **0** |

- **A Philippine marketplace has charged zero VAT on every order it has taken,
  and has no PH tax region at all.** That is a compliance question, not a
  backlog item, and it appeared nowhere on this board before 2026-12-25.
- **Turning on a rate today breaks the ledger.** Upstream never rounds
  `subtotal`/`tax_total` to the centavo, so `toMinor` raises
  `MoneyPrecisionError` on most orders — ₱99.99 at 12% is 11.9988. Proven in
  test against the frozen `money.ts`. `ubid-ph-vat.sql` and
  `ubid-tax-governance.sql` are therefore **deliberately not applied**, recorded
  as a decision rather than inferred from absence.
- **Tax-inclusive pricing silently shrinks the commission base** by 1/(1+rate).
- **The decisions, in the order the code needs them:** the rate · inclusive or
  exclusive · the TIN · registration status (`VAT_REGISTERED`,
  `NON_VAT`, `NOT_REGISTERED`) · treatment of exempt categories. `assertRuled`
  refuses to charge until a policy row is `ACTIVE`, so none of this is
  guessable by the code and none of it has been guessed.

## 11.3 F-30 and F-31 · the data only the owner can supply

**Nothing here has been invented, and nothing here can be.** The gates refuse
rather than guess, so uBid cannot ship a parcel until these arrive. Both import
paths validate every row and write **all or nothing** — a partial import is the
one outcome that would be unrecoverable, because a half-measured catalogue looks
measured.

### F-30 · variant measurements → `ubid_variant_shipping`

One CSV row per **(seller, variant)** pair, because the measurement belongs to
the seller: two sellers ship the same shoe in different boxes, and the parcel a
carrier rates is the one *that* seller packs. **193 of 250 live variants are
offered by 2–5 sellers.**

| Column | Type | Required | Rule enforced by DDL |
|---|---|---|---|
| `seller_id` | text | **yes** | must exist; must actually offer the variant |
| `variant_id` | text | **yes** | must exist and be live |
| `weight_grams` | integer | **yes** | **> 0** — `0` is refused, not accepted as "light" |
| `length_mm` | integer | **yes** | **> 0** |
| `width_mm` | integer | **yes** | **> 0** |
| `height_mm` | integer | **yes** | **> 0** |
| `package_type` | enum | no (default `BOX`) | one of `BOX` `POLYBAG` `ENVELOPE` `TUBE` `PALLET` |

- **🔑 The measurements are `NULL` today, not `0`.** Any backfill written against
  `weight = 0` matches **nothing**. This has already been the source of one wrong
  plan.
- **🔑 The 50 seeded products already carry a weight** (1200 g × 40, 400 g × 10)
  that no source stands behind. An import **must not** treat those as measured
  and must not silently overwrite them without saying so.
- `source` is set by the importer to `IMPORT_CSV`, never by the file. `source`
  may not be `SELLER` unless `source_ref` equals the row's own `seller_id` —
  a DDL CHECK, so a file cannot claim another seller authored a measurement.
- A row reaches `shippable_state = 'SHIPPABLE'` only when all four measurements
  are present **and** `source <> 'UNSET'`. That is a CHECK, not a code path.

### F-31 · seller origin addresses → `seller_address`

One row per seller who ships. **There is no Philippine origin address anywhere
in this build, and the 40 Berlin rows are test data** (40 rows, 2 distinct
streets — `1 St` ×38, `1 Test St` ×2 — all inside the 2026-09-02→04 probe
window). They have not been deleted or edited.

| Column | Required | Format |
|---|---|---|
| `seller_id` | **yes** | must exist |
| `address_1` | **yes** | street and number |
| `address_2` | no | barangay / unit |
| `city` | **yes** | |
| `province` | **yes** | ISO 3166-2:PH **code**, e.g. `PH-CAV`; NCR is `PH-00` |
| `postal_code` | **yes** | 4 digits |
| `country_code` | **yes** | `ph` (lower case, as Medusa stores it) |
| `phone` | **yes** | E.164, `+63…` — carriers reject anything else |
| `company` / `first_name` / `last_name` | **yes, one of** | the pickup contact |

- **🔑 Province is an ISO code, not a name.** The 77 entries are read from the
  single copy the repository already keeps (`country-states.ts`) rather than
  restated, so a mistyped province becomes an unresolvable code rather than a
  plausible-looking address that a carrier silently fails to collect from.
- **A seller still will not become `SERVICEABLE` on this data alone.**
  Verification demands a connected carrier, so J&T credentials remain a separate
  blocker. Supplying addresses makes the gate *passable*; it does not pass it.
