# uBid Innovation Backlog

**Status:** DESIGN ONLY, 2026-12-25. Nothing here is scheduled. Ranking is a
recommendation for owner selection, not a selection — §0 rule 2 of the master
roadmap reserves that.

**How the ranking works.** Four axes, scored against this build as it actually
is on 2026-12-25, not against a healthy one.

- **Fit** — value to a Philippine marketplace specifically.
- **Effort** — S / M / L / XL against what exists.
- **Dependency** — what must be true first. A credential nobody has is a hard
  stop, not a risk.
- **Reuse / adapt / build** — the honest ratio.

🔑 **The ranking is dominated by one fact: the five walls are commercial, not
technical.** Xendit, J&T, the commission rate, the FX gate and PH supply block
most of the high-value items. So the top of this list is deliberately *not* the
highest-value work — it is the highest-value work that can actually be finished.

---

## The ranking

| # | Item | Fit | Effort | Blocked by | Ratio |
|---|---|---|---|---|---|
| 1 | Preloved category with condition grades | **High** | **M** | nothing | reuse-heavy |
| 2 | Daily-return mini game | Medium | **S** | ⚖️ legal | **almost pure reuse** |
| 3 | GCash and Maya checkout | **Highest** | M | **Xendit** | adapt |
| 4 | Auction trust | High | L | live L0–L2 | build |
| 5 | Proxy bidding + target-price auto-buy | Medium | M | item 4 | build |
| 6 | Creator commission on live sessions | Medium | L | live + commission rate | build |
| 7 | AI shopping assistant | Medium | **XL** | catalogue quality | build |

---

### 1 · Preloved category with condition grades

**Why first.** It is the only item on this list with high PH fit, no credential
dependency, no legal unknown, and no dependency on the live-commerce programme.
Secondhand is a very large PH category and uBid's auction ambitions point
straight at it. It is also the only item that *improves* the catalogue rather
than building on top of a weak one.

- **Reuse** `product_attribute` / `product_attribute_value` / `product_category_attribute` already exist upstream. Category taxonomy exists. `ubid-intake` supplies the refusal vocabulary.
- **Adapt** the vendor product form for a required grade on preloved listings; search facets for grade.
- **Build** the grade scale itself, the evidence rules (photos of defects), and the dispute link between a claimed grade and a delivered item.
- 🔑 **A grade is a claim, so it needs the same treatment as a price.** It must be seller-attested, recorded with who set it and when, and immutable once an order exists — otherwise "it was listed as Good" is unfalsifiable, which is the exact failure C-12 exists to prevent for prices.
- **Watch** condition grading interacts with returns, and returns have **no card on the board at all**.

### 2 · Daily-return mini game

**Why second, not first.** It is the cheapest thing on the list — the mechanics
are already built — but it is also the least valuable, and it carries a legal
unknown that the others do not.

- **Reuse** `ubid-engagement/checkin.ts` (streaks, server-derived day), `wheel.ts` (published odds enforced in DDL), `ledger.ts` (append-only, overdraw-proof), `fraud.ts` (abuse caps), `ubid-coupons` (`issue.ts`, `prizes.ts`, `wallet.ts`). **All proven, all tested.**
- **Adapt** the wheel's prize table into a second game surface.
- **Build** little — a new surface over existing mechanics.
- ⚖️ **UNKNOWN — Philippine prize-promotion permit rules.** PH regulates sales promotions with prizes, and a permit may be required before running one. **This has not been researched and is flagged for legal review.** It applies to the existing welcome wheel too, not only to this item, and the wheel is already live to buyers.
- 🔑 **The same rule already enforced applies here: no purchase may buy a play.** There is no `order_id` on a spin and there must be none on a play.

### 3 · GCash and Maya checkout

**Highest commercial value on this list, and entirely blocked.** These are the
dominant PH consumer payment methods; card penetration is low. A PH marketplace
without them is not really open for business.

- **Dependency** both are reached **through** Xendit as channels, not as separate integrations. Payments are parked with no credentials, so this cannot start.
- **Reuse** the frozen money core (`f83e9e7d`), `ubid-payments` (`signature.ts`, `translate.ts`, `xendit-adapter-contract.unit.spec.ts` — 76 assertions already exist).
- **Adapt** the existing adapter contract for e-wallet channel semantics, which differ from cards: redirect-based, no pre-auth, and **refunds behave differently**.
- **Build** channel selection at checkout and the redirect return path.
- 🔑 **Everything up to the credential boundary is already proven.** The honest statement is that this is one credential away from starting, not one quarter away.

### 4 · Auction trust

Pre-qualified bidders, buyer protection, extending timers. **Fully specified
already** in [`LIVE_COMMERCE_ENGINEERING_PHASE.md`](./LIVE_COMMERCE_ENGINEERING_PHASE.md) §7.

- **Dependency** live L0–L2. It is phase L3 of that programme and should not be
  pulled out of it — an auction with no room to run in is not a feature.
- **Reuse** `pg_advisory_xact_lock` (proven against a real race with a naive
  control), the append-only ledger, `ubid-price-history` for any "was".
- **Build** the engine.
- 🔑 **The anti-snipe cushion cannot be chosen yet.** It must exceed the measured
  **p95** Manila glass-to-glass latency, which L5 measures. Until then the
  auction is designed to **refuse to open a lot** rather than default a value.

### 5 · Proxy bidding and target-price auto-buy

- **Dependency** item 4. Proxy bidding is already in the live design.
- **Adapt** `ubid-wanted` (buyer demand posts) and `ubid-alerts` price-drop
  watching — **target-price auto-buy is a Wanted post with a trigger**, which is
  a meaningful shortcut.
- 🔑 **The maximum must never leave the server** — not to the client, not to the
  room, not to a log a seller can read. A leaked proxy maximum defeats the whole
  mechanism.
- 🔑 **Auto-buy spends money without a human present**, so it needs a standing
  mandate with a cap, an expiry, and a cancel that is instant and provable. The
  nearest precedent is `ubid-bargain/mandate.ts`.

### 6 · Creator commission on live sessions

- **Dependency** live sessions, **and the production commission rate — which is
  an open owner decision with no card of its own.** The commission engine has no
  board card at all.
- **Reuse** the frozen ledger's allocation; seller payout holds.
- **Build** attribution (which creator gets credit for which sale), which is the
  hard part and is genuinely unsolved here.
- 🔑 **Attribution is a money question, so a guess is a payout error.** It needs
  a rule the creator and the seller both agreed to in advance.

### 7 · AI shopping assistant

**Ranked last on purpose, and the reason matters more than the rank.**

- **Dependency** catalogue quality. Today: **0 of 250 variants carry a GTIN**,
  **1,112 of 1,214 peso prices are fabricated FX**, **no variant has a
  measurement**, and the product matcher has **never run**. An assistant over
  that catalogue would answer confidently and wrongly, at scale.
- **Reuse** `ubid-trending`, `ubid-merchandising`'s effective price,
  `ubid-engagement`'s real-data scarcity reads.
- **Build** most of it.
- 🔑 **This is the honesty gate's hardest case.** `ops/honesty/check.ts` can
  check that a displayed number traces to a row; it cannot check that a
  generated sentence is true. Shipping an assistant means accepting a
  buyer-facing surface the existing guard cannot police — and the day's clearest
  lesson was that `soldSince` read the wrong table and returned a *true count of
  nothing* while every static check passed.

---

## Legal review requested

⚖️ **Philippine prize-promotion permit rules — UNKNOWN, not researched.**
Applies to item 2 **and to the welcome wheel already live to buyers**. This is
the only item on this page that affects something already shipped.

⚖️ Also outstanding from elsewhere, repeated so it is in one place: PH consumer
law for live auctions, and marketplace developer-agreement terms for the import
tool.

## Standing note — welcome wheel is ON for the demo (2026-12-25)

`ubid_engagement_flag.welcome_wheel = true`, by owner decision, with **no timed
window**. It is reachable to anyone who can open the storefront, and a win
writes a real PHP credit row to the append-only reward ledger.

⛔ **It must be OFF before any real-user launch.** The Philippine prize-promotion
permit question (DTI sales-promotion permit for a game of chance) is still
UNKNOWN and unreviewed. Turning it off is one statement and needs no deploy:

```sql
UPDATE ubid_engagement_flag SET enabled = false, updated_at = now() WHERE key = 'welcome_wheel';
```

No ledger row is ever deleted or edited to disable it — the flag gates the
surface, the ledger stays as the record of what was granted.
