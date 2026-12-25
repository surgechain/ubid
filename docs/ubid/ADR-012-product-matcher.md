# ADR-012 · The product matcher — shadow mode first, bias toward splitting

- **Status** DESIGN ONLY. No owner rulings. No code, no schema, no migration.
- **Date** 2026-12-25
- **Roadmap item** S-6 · Product matcher (first-class, shadow mode first)
- **Supersedes nothing.** Extends ADR-002 invariant 7 ("the matcher stays in
  shadow mode") from a frozen property into a stated design.
- **Why this document exists** S-6 reads
  `DESIGNED (UNVERIFIED — design not in this repository)`
  (`UBID-MASTER-ROADMAP.md:134`), and the roadmap's own evidence line calls that
  "an evidence gap of exactly the kind this roadmap was created to close"
  (`:135`). Amendment rule 3 requires a design to exist *in the repository* as an
  ADR before S-6 may be promoted to `DESIGNED`. This closes that one gap and
  nothing else.

### ⛔ Provenance — read this before trusting any paragraph

The prior S-6 design was held in a previous session's agent memory and **is not
recoverable**. Nothing here is a recovery of it. Every section is one of two
things, marked throughout:

- **[RECONSTRUCTED]** — read back out of code, schema and the live database that
  already exist in this tree. These are statements of fact with a `file:line`.
- **[NEW]** — a proposal written now, by this audit, with no prior approval
  behind it. Treat as a first draft, not as a recovered decision.

Where the two conflict, the code wins: `apps/api/src/lib/ubid-import/matcher.ts`
is shipped, frozen under ADR-002, and is the only authority on what the matcher
actually does today.

---

## 1. What exists today

Read-only audit of the committed tree and the live database
(`DATABASE_URL` in `apps/api/.env`, `SELECT` only, no writes).

### 1.1 🔑 The matcher is not missing. It is built, frozen, and has never run.

**[RECONSTRUCTED]** S-6 is listed as a design gap, but the *implementation*
already ships:

| Piece | Where | State |
|---|---|---|
| Matcher itself | `apps/api/src/lib/ubid-import/matcher.ts:39-141` | ✅ built, shadow mode |
| Lookup deps (GTIN / seller SKU / title) | `apps/api/src/lib/ubid-import/repo.ts:7-44` | ✅ built, read-only, tenant-scoped |
| Proposal record (columns) | `ops/migrations/2026-09-02-ubid-import-schema.sql:59-70` | ✅ migrated |
| CSV call site | `apps/api/src/api/vendor/imports/route.ts:80` | ✅ wired |
| Shopify call site | `apps/api/src/lib/ubid-shopify/ingest.ts:108` | ✅ wired, same function |
| Human decision endpoint | `apps/api/src/api/vendor/imports/[id]/items/[itemId]/route.ts:14-115` | ✅ built |
| Commit / attach path | `apps/api/src/lib/ubid-import/commit.ts:79-235` | ✅ built |

Both acquisition channels call **one** matcher — ADR-004's "ingestion adapter,
not a second importer" is real, not aspirational (`ingest.ts:3` imports from
`../ubid-import/matcher`).

The current scoring, verbatim from `matcher.ts`:

```
GTIN hit         → 0.98   matcher.ts:54     (variant.ean|upc|barcode, or offer.ean|upc — repo.ts:8-20)
seller's own SKU → 0.95   matcher.ts:69     (same seller already maps this sku — repo.ts:21-29)
title overlap    → ≤0.80  matcher.ts:84     ("enough to propose, never enough to be sure")
AUTO   = 0.90            matcher.ts:14
REVIEW = 0.55            matcher.ts:15
AMBIGUITY_GAP = 0.06     matcher.ts:16
```

**🔑 A structural consequence nobody has written down.** Title alone is capped
at 0.80 (`matcher.ts:84`) and `AUTO` is 0.90 (`:14`). **No title match can ever
reach `PROPOSED_MATCH`** — by arithmetic, not by policy. Only a GTIN or the
seller's own SKU history can. That cap is the single most important safety
property in the file and it is currently an accident of two constants rather
than an asserted invariant. §6 ruling 1 proposes asserting it.

### 1.2 🚨 The identifier coverage this catalogue actually has: **zero**

**[RECONSTRUCTED]** — live database, today:

```
product (live)          50      product (soft-deleted)   57
product_variant (live) 250      product_variant (deleted) 57
offer (live)          1107      sellers with live offers    5
```

```
product_variant WHERE deleted_at IS NULL:
  total 250 · ean 0 · upc 0 · barcode 0 · sku 250
  variants with no identifier of any kind: 250  ← all of them

offer WHERE deleted_at IS NULL:
  total 1107 · ean 0 · upc 0 · sku 1107
```

Not "coverage is poor". **Not one of 250 live variants and not one of 1107 live
offers carries a GTIN, EAN, UPC or barcode.** This is the same shape of finding
as ADR-010's F-30 (307 variants, zero weights) and it has the same cause: the
catalogue is seed data, not imported data.

The matcher's strongest and only auto-grade signal therefore **matches nothing
in this catalogue**. `byGtin` (`repo.ts:8`) would return zero rows for every row
of every import run against the live catalogue as it stands today.

**⚠️ The one proven GTIN case is now in the residue.** ADR-002's headline proof
— seller B's `4800000123459` attaching to seller A's existing product — is
still findable, but only among soft-deleted rows: 11 variants carry that EAN and
**every one of them has `deleted_at IS NOT NULL`**, across four different
product titles (`uBid Test Compete Lamp 2200K` ×8, two distinct
`Zephyr Block Set …` products). `repo.ts:12` filters `v.deleted_at IS NULL`, so
those are invisible to the matcher. Re-running ADR-002's two-seller acceptance
against the live catalogue today would find **no GTIN hit at all** — the proof
is historical, not reproducible in place. This is F-22's import residue
(`UBID-MASTER-ROADMAP.md:204`) with a sharper edge than F-22 records: the
residue is not merely untidy, it contains the matcher's only evidence.

### 1.3 🚨🚨 The 193 shared variants were **seeded, not matched**

**[RECONSTRUCTED]** The roadmap records 193 of 250 variants offered by 2–5
sellers. That is correct:

```
sellers on variant:  1 → 57 variants   2 → 54   3 → 49   4 → 38   5 → 52
                                       └──────── 193 ────────┘
variants with no offer: 0
```

**How they came to share a variant.** They did not:

```
ubid_import_job    0 rows
ubid_import_item   0 rows
ubid_import_event  0 rows

offer (live): all 1107 created on 2026-09-02, 5 distinct created_by
offers per seller: 237 · 229 · 229 · 212 · 200   (≈ every seller on ≈ every variant)
offer.sku = variant.sku:  0 of 1107     offer.sku ≠ variant.sku: 1107 of 1107
distinct offer SKUs per variant: up to 10
```

**⚖️ Finding: the matcher has never run on anything that is in the catalogue
now.** Every import table is empty. All 1107 offers were written in one batch, on
one day, by a seeder that attached each seller to nearly every variant directly.
The "193 variants with 2–5 competing sellers" figure — which every Comparison
feature's value rests on — is **a fixture, not an outcome of matching**. No row
in this database has ever been through `matcher.ts`.

This matters for S-6 far beyond tidiness: there is **no labelled data**. The
matcher's own header says so (`matcher.ts:8-12`): "with 50 seeded products in
one category there is no labelled set to fit against, so committing anything on
confidence alone would be a guess wearing a number." Measuring precision/recall
— S-6's stated success metric (`UBID-MASTER-ROADMAP.md:138`) — currently has
nothing to measure against.

### 1.4 ⚠️ What the audit found broken

**🚨 M-1 · `accept` on an ambiguous row silently attaches to the machine's best
guess.** This is a real leak in ADR-002 invariant 7, and it is two lines:

- `.../items/[itemId]/route.ts:96` — `decided_variant_id` is only written when
  `decision === "relink"`. An `accept` leaves it `NULL`.
- `commit.ts:87-88` —
  ```ts
  const proposed = ["ready", "ambiguous"].includes(it.state) ? it.matched_variant_id : null
  const v = it.decided_variant_id || proposed
  ```

So a seller who accepts an `AMBIGUOUS` row **without choosing a candidate**
attaches their offer to `candidates[0]` — the matcher's top guess, on a row the
matcher itself declared too close to call (`matcher.ts:119-121`, gap < 0.06).
A human pressed a button, so this is not an auto-merge; but the human was not
shown that they were deciding, and the record cannot distinguish "the seller
chose this variant" from "the seller accepted and the machine chose". The
comment at `commit.ts:82-86` shows this exact class of bug was already fixed
once for `PROPOSED_NEW` rows; `ambiguous` was left in.

**⚠️ M-2 · `brand` is normalised, stored, and never scored.** `brand` is parsed
(`types.ts:7`), persisted (`2026-09-02-ubid-import-schema.sql:53`), and present
in both fixtures (`ops/fixtures/import-golden-slice-seller-a.csv:1`). The
matcher never reads `item.brand` — `grep brand matcher.ts` returns only the
comment on `repo.ts`'s dep at `matcher.ts:23` ("loose title/brand lookup"),
which `byTitle` (`repo.ts:30-43`) does not honour: it queries `p.title` only.
The comment describes a lookup that was never built.

**⚠️ M-3 · `byTitle` recall collapses silently at scale.** `repo.ts:31-39` takes
the first three tokens longer than two characters, ORs them as
`p.title ILIKE '%token%'`, and `LIMIT 60`. On 50 products that is complete. On a
catalogue where ten thousand titles begin with one popular brand token, the
`LIMIT 60` truncates to an arbitrary 60 rows with no ordering and **no signal
that truncation occurred** — recall degrades into silence, and
`evidence.title_lookup.considered` (`matcher.ts:90`) reports 60 as if that were
the candidate universe. S-13 catalogue breadth is the event that triggers this.

**⚠️ M-4 · Near-duplicate titles are already live, and they are distinct
products.** The 50 live titles include several pairs that differ by one token:

```
Comet Star · Comet Star Icon · Comet Star Icon Low
Meridian Twin-Strap Sandal · Meridian Twin-Strap Buckle Sandal
Strive Pro FG Cleats · Strive Pro Mid-Cut Firm Ground Cleats
Strive Talon League FG Cleats · Strive Talon Pro FG Cleats
Strive Taekwondo Trainers · Strive Taekwondo Ballet Trainers
Cottonwood Flag Wallet · Cottonwood Flag Zip Wallet · Cottonwood Flag Pouch
```

Run `tokenOverlap` (`matcher.ts:30-37`, `hit / max(|A|,|B|)`) over
`Meridian Twin-Strap Sandal` against `Meridian Twin-Strap Buckle Sandal`: 4 of 5
tokens, 0.80; variant titles `EU 40` contribute 0 because both tokens are
two characters and are filtered at `matcher.ts:31`; score `0.80 × 0.7 = 0.56`.
That lands **one hundredth above** `REVIEW = 0.55` — it becomes a proposal
rather than a new product. The 0.80 cap saves it from `PROPOSED_MATCH`
(§1.1), so the machine proposes and a human refuses. **The safety margin on
this catalogue's hardest real case is 0.01.** That is not a bug; it is the
thinnest acceptable result, and it is the argument for §4.

**⚠️ M-5 · No regression check covers the matcher.** `ops/acceptance/regression.py`
holds 28 checks; none asserts a matcher property. `two-seller-checkout.py:22-24`
asserts the GTIN *outcome* (exactly one live variant carries `4800000123459`)
and that assertion cannot pass today — §1.2.

**⚠️ M-6 · There is no merge. At all.** No table, route, workflow or script
merges two canonical products. `grep -ri merge` across `apps/api/src`,
`packages/core/src` and `ops` returns only unrelated hits (shipping repo,
bargaining mandate, Medusa validators). **The reversal path S-6's "do not cross"
line demands (`UBID-MASTER-ROADMAP.md:140`) does not exist, and neither does
the forward path.** Today a false split is permanent-but-harmless and a merge is
simply impossible, which is — by luck rather than design — the correct bias.

---

## 2. Which strategies are viable **on this catalogue**

**[RECONSTRUCTED]** from §1.2's numbers. The general answer and the answer here
differ sharply, and that difference is the whole point of this section.

| Strategy | Generally | On uBid today | Why |
|---|---|---|---|
| **Exact GTIN / EAN / UPC** | The only safe auto-grade signal | ⛔ **matches nothing** | 0 of 250 live variants, 0 of 1107 offers carry one (§1.2) |
| **Seller's own SKU history** | Narrow but exact | ⚠️ works, but only within one seller | `repo.ts:21-29` is scoped `seller_id = :s`. It makes **re-imports converge**; it can never make *two sellers* meet, which is S-6's actual objective (`:137`) |
| **Normalised title + brand** | Proposal-grade only | ⚠️ the only signal that can fire — and brand is not wired (M-2) | Title-only scoring, capped 0.80, margin 0.01 on the hardest live pair (M-4) |
| **Attribute vectors** | Strong where attributes are rich | ⛔ **not possible** | `product` has **no brand column** (24 columns, audited). `product_attribute_value`: **22 rows total** across 50 products — `Color` 13, `Size` 6, `Condition` 3. There is no vector to build |

**⚖️ Conclusion — and it is uncomfortable.** On the catalogue as it exists, the
matcher's only *live* signal is the one it is explicitly forbidden to act on
alone. Cross-seller matching, S-6's objective, is **unachievable by identifier
today** and achievable by title only as a proposal a human confirms.

**🔑 This reframes S-6's critical path.** S-6 is blocked less on algorithm than
on **identifier supply** — exactly as ADR-010's F-30 found shipping blocked on
catalogue data rather than on carrier code. Three facts make the point:
`ean` is already captured where valid (ADR-002 invariant 9), already written on
create (`commit.ts:137`) and on offer (`commit.ts:208`), and already read from
both variant and offer (`repo.ts:8-20`). **The pipeline is ready; the data is
absent.** The cheapest real progress on S-6 is getting GTINs into the catalogue,
not tuning a score.

### 2.1 [NEW] The proposed strategy, in bands

Reconstructing the band structure from `matcher.ts` and proposing where it goes:

```
TIER 1 — IDENTITY, auto-grade (the only tier that may ever auto-merge)
  valid GTIN, check-digit verified upstream (ADR-002 invariant 9)
  → today: fires on nothing (§1.2)

TIER 2 — CONVERGENCE, exact but single-tenant
  this seller's own (seller_id, sku) history
  → re-import idempotence. NOT cross-seller. Never auto-merge: it proves
    "this seller said this before", not "this is the same real item".

TIER 3 — RESEMBLANCE, proposal-grade only, hard-capped below AUTO
  normalised title (+ brand, M-2) + variant-axis agreement
  → a human confirms. Always. The 0.80 cap (matcher.ts:84) is what makes
    this tier safe, and it must become an asserted invariant, not a constant.

TIER 4 — ATTRIBUTES
  ⛔ not designed. There is no attribute data to design against (§2).
     Revisit only when a department with real attributes exists (S-13).
```

**[NEW] One addition this audit would make to Tier 3: a negative signal.** M-4's
pairs differ by an *extra* qualifying token (`Buckle`, `Zip`, `Low`, `Ballet`,
`Mid-Cut`). `tokenOverlap`'s `max(|A|,|B|)` denominator already penalises the
asymmetry, but weakly. A token present in exactly one title and absent from the
other — particularly a modifier — is **evidence against** a match, and the
current scorer has no way to express evidence against anything. Every signal in
`matcher.ts` is additive. ⚠️ This is a proposal, not a recovered decision, and it
needs the labelled set from §3 before anyone fits a weight to it.

---

## 3. Shadow mode — what it already means, and what it must mean

**[RECONSTRUCTED]** Shadow mode is not future work. It is the shipped behaviour,
frozen as ADR-002 invariant 7, and the roadmap requires it stay that way
(`UBID-MASTER-ROADMAP.md:133`, "shadow mode first").

**The proposal record is already auditable.** `ubid_import_item`
(`2026-09-02-ubid-import-schema.sql:59-70`) stores, per row:

```
match_state       PROPOSED_MATCH | AMBIGUOUS | PROPOSED_NEW | INVALID
match_confidence  numeric(4,3)
match_method      gtin | seller_sku | title | none
candidate_ids     jsonb  ← the full ranked candidate array, scores and evidence
match_evidence    jsonb  ← per-signal lookup counts + the thresholds in force
decision / decided_variant_id / decided_by / decided_at   ← the human half
```

`candidate_ids` is misnamed: `route.ts:61` writes the whole candidate array
(`JSON.stringify(candidates)`), not ids — so every proposal keeps its losing
candidates and their scores. That is precisely the shape a labelled set needs.
`match_evidence` also records the thresholds that were in force at decision time
(`matcher.ts:136`), so a later threshold change cannot retroactively relabel old
proposals. **[RECONSTRUCTED] — this is good design already present, and it is
worth saying plainly because it is the asset §1.3 says uBid does not yet have
any rows in.**

Every decision is additionally event-logged (`import.item.decided`,
`.../items/[itemId]/route.ts:111`) into append-only `ubid_import_event`.

### 3.1 [NEW] What shadow mode still needs

1. **Close M-1.** `accept` on an `AMBIGUOUS` row must require an explicit
   `variant_id`, or be rejected with "choose a candidate or mark this a new
   product". Without it the record cannot tell a seller's choice from the
   machine's. Smallest, highest-value fix in this ADR.
2. **Record the counterfactual.** Shadow mode's purpose is calibration, so each
   decision must also store *what the matcher would have done* at each candidate
   threshold — that is what turns the proposal log into a precision/recall curve
   instead of a pile of rows.
3. **Never silently truncate (M-3).** `byTitle` must report truncation as
   evidence; a capped lookup is a recall failure and must be visible as one.
4. **A shadow-mode assertion in `regression.py` (M-5):** no code path may write
   an offer against a matcher-proposed variant without a human decision row.
   ADR-002 invariant 7 currently has no test; M-1 is what happens to an
   invariant with no test.

---

## 4. ⚖️ The failure modes, and which way to be wrong

This is the core argument of the ADR and it is **[NEW]** — the prior design's
reasoning is not recoverable, so this is argued from this repository's own
structure.

### 4.1 False merge — two different products become one canonical product

**Consequence, stated plainly: one seller's offer sells another seller's item.**
A buyer lands on one product page, compares offers that are presented as
competing on the same thing, and buys the cheapest. If the merge was wrong, the
cheapest offer is a *different product*. The buyer receives the wrong item from
a seller who never listed the item they appeared to be selling.

Why this is the expensive, hard-to-reverse direction — each reason is a fact in
this tree, not a generality:

1. **There is no un-merge. There is no merge.** M-6: no code in the repository
   merges or splits canonical products. A wrong merge today could only be undone
   by hand-editing production.
2. **The damage propagates into the money core before anyone notices.** An offer
   carries its own price (`offer_id` price rule, ADR-002 invariant 3), inventory
   and reservations (invariant 5). A mis-merged offer transacts: order, payment,
   commission, payout — all through a ledger whose whole premise is
   append-only. Reversing the catalogue does not reverse the settlement; it
   produces a compensating entry, i.e. a *second* economic event (ADR-008/009).
3. **It corrupts C-12 price history, which cannot be edited.**
   `ubid_price_history` is append-only by trigger
   (`2026-09-04-ubid-price-history.sql:59-71`: `RAISE EXCEPTION
   'ubid_price_history is append-only'`). It currently holds **3454 BASELINE
   rows and zero observed changes**. Prices from two different products, once
   gathered under one canonical product, become one price series forever. Every
   downstream claim built on that series — C-9 Flash Deals, D-7 price-drop
   alerts, any "was ₱X" assertion — is then making a discount claim against a
   price for a different item. **The record that exists specifically so a
   discount claim can be trusted becomes the thing that cannot be trusted, and
   by design it cannot be corrected.**
4. **It is a trust failure, not a data failure.** uBid's premise is "sellers
   compete on one product" (ADR-002). A false merge makes the comparison itself a
   lie — and comparison is the product.

### 4.2 False split — a duplicate canonical product

**Consequence: two pages for one real item.** Sellers are spread across both, so
neither page shows the full set of competing offers. Comparison is weaker than it
could be. Search looks untidy.

Why it is cheap: **nobody is ever sold the wrong thing.** Every offer still
points at a product that genuinely describes the item the seller listed. No
buyer is misled, no payout is misdirected, no price history is contaminated —
each series stays attached to the product it actually described. The defect is
*visible* (two near-identical pages) rather than silent, it is *discoverable* by
exactly the title-similarity machinery that caused it, and it degrades a
feature's value rather than breaking a transaction's correctness. The catalogue
already carries 57 soft-deleted products behind the live 50 (§1.2, F-22) and
nothing is broken as a result — residue is survivable in a way mis-sale is not.

### 4.3 ⚖️ The ruling this ADR argues for

**The matcher must be biased toward splitting, and the bias must be asymmetric
by construction rather than by tuning.**

```
  a false merge  →  wrong item sold · append-only money and price records
                    contaminated · no reversal path exists · trust in the
                    comparison itself is what breaks
  a false split  →  a duplicate page · weaker comparison · nobody misled ·
                    fixable by the same signal that caused it
```

These are not two errors of the same kind at different rates. One is a
correctness failure that reaches a buyer and a ledger; the other is a quality
failure that reaches a page. **A matcher may not trade them off against a single
accuracy number**, which is why §6 ruling 7 insists precision and recall be
ruled on separately and never summarised into one figure.

Three structural expressions of the bias, all **[RECONSTRUCTED]** as already
present in `matcher.ts` and proposed here for promotion to invariants:

1. **Only an exact, validated identifier may ever reach the auto band.**
   Resemblance is capped below `AUTO` arithmetically (§1.1) — not configured
   below it. A config value can be edited by someone who does not know why.
2. **Ambiguity resolves to a human, never to the better guess.** `matcher.ts:119-121`
   already does this; M-1 is the hole in it.
3. **When in doubt, propose a new product.** `matcher.ts:117-118` —
   below `REVIEW`, `PROPOSED_NEW`. A duplicate is the designed failure.

---

## 5. ✅ Work that can proceed immediately — credential-free, no rulings needed

Nothing here needs a threshold ruling, and nothing touches the frozen money core
or the shipping lane.

1. **Close M-1** — require `variant_id` to accept an `AMBIGUOUS` row, and assert
   it in `regression.py`. Two files, and it closes a live hole in a frozen
   invariant.
2. **Assert the 0.80/0.90 relationship as a test (§1.1)** — "no title-only score
   can reach `AUTO`" must fail a test if someone edits a constant. Mechanical,
   the way ADR-010 §2 made its no-hard-coded-carrier rule a grep.
3. **Make truncation visible (M-3)** — `byTitle` reports when it hit `LIMIT 60`.
4. **Wire `brand` into Tier 3 (M-2)** — it is already parsed and stored;
   `byTitle` ignores it. Scoring weight stays unfit until §3 has rows.
5. **Build the labelled set (§1.3's real blocker)** — the proposal record already
   captures everything needed (§3); what it lacks is **rows**. Run the two
   fixtures and real seller files through the pipeline in dry-run and label the
   outcomes by hand. Until this exists, S-6's success metric cannot be computed
   at all.
6. **A near-duplicate audit of the live 50 (M-4)** — score every live title pair
   against the shipped scorer and record which real pairs land near 0.55. That
   is a labelled set uBid can build *today*, from data it already has, with no
   import at all.
7. **Identifier supply (§2's 🔑)** — require or strongly prompt for GTIN at
   import, and record which sellers can supply one. This is catalogue work, it
   blocks the matcher's only auto-grade tier, and it is the S-6 analogue of
   ADR-010's F-30.

**Blocked on rulings only:** enabling any auto-merge band, and building the merge
and reversal machinery at all (M-6).

---

## 6. ⚖️ Rulings owed before implementation

All **[NEW]** as questions; S-6 already names the first two
(`UBID-MASTER-ROADMAP.md:139`).

1. **Is there ever an auto-merge threshold, and may resemblance reach it?**
   §4.3 argues: auto-merge only on a validated identifier, resemblance never,
   and the cap asserted by test rather than set by constant. Owner must rule,
   because today it is an unremarked arithmetic coincidence.
2. **What makes shadow mode finishable?** How many labelled proposals, at what
   precision, before auto-merge is even discussable. Without a number, "shadow
   mode first" has no exit condition and S-6 can never be closed.
3. **Who adjudicates?** The seller sees their own rows only
   (`repo.ts:5-6`, tenant-scoped); a cross-seller merge affects a *shared*
   canonical product and other sellers' offers. S-5 ruled import corrections are
   the seller's, not an operator's (`:128-129`). **A cross-seller merge cannot
   be, by that same logic** — a seller must not be able to move another seller's
   offers. This ADR has no answer; it flags that S-5's principle does not extend
   here and an operator or admin role is implied.
4. **Is a merge reversible, and how?** M-6: nothing merges today. The ruling must
   decide whether a merge is (a) a reversible re-pointing of `offer.variant_id`
   with the losing product retained and tombstoned, or (b) destructive. §4.1
   argues (a), and that *no merge ship at all* until its reversal ships with it —
   the mechanism ADR-004's `overrides` already uses to make "use the Shopify
   value again" real.
5. **🔑 What happens to prices and to C-12 history when two products merge?**
   The most load-bearing ruling, and the audit narrows it usefully.
   `ubid_price_history` keys on `price_id` / `price_set_id`
   (`2026-09-04-ubid-price-history.sql:17-21`) — **not** on variant or product.
   A seller's price identity is the `offer_id` rule (ADR-002 invariant 3).
   Therefore: **a merge that re-points `offer.variant_id` and leaves offer rows,
   price sets and rules untouched preserves every price series intact.** A merge
   implemented by deleting and recreating offers would instead emit `DELETED`
   then `CREATED` into an append-only table — fabricating a price change that
   never happened, permanently, in the record that exists to make discount claims
   trustworthy. ⚖️ **Ruling sought: a merge re-points; it never re-creates.**
   Also owed: whether the merged product's history is presented as one series or
   kept separable by origin, and what a buyer is shown about a price recorded
   before the merge.
6. **What happens to offers, inventory and in-flight orders at merge time?**
   One-offer-per-`(seller, sku)` (ADR-002 invariant 10, `commit.ts:187-200`) is
   enforced per seller; merging two products can bring two offers from the *same*
   seller onto one product. Which survives, what happens to the other's stock,
   reservations and open orders, is unruled.
7. **Precision and recall ruled separately, never as one number.** §4.3's
   argument. Owner should set a precision floor for merges and accept whatever
   recall follows — not an F-score, which prices a wrong sale against a duplicate
   page as though they were the same currency.

---

## 7. Success metric

Amendment rule 2 — an item without a success metric cannot be prioritized. S-6's
recorded metric is "match precision/recall measured in shadow mode before any
auto-merge is enabled" (`UBID-MASTER-ROADMAP.md:138`). §1.3 shows it is currently
**uncomputable**: zero import rows, therefore zero proposals, therefore no
denominator.

**[NEW] The metric, made computable, in the order it becomes available:**

| # | Metric | Computable from | Available |
|---|---|---|---|
| 0 | **Labelled proposals in existence** (today: **0**) | `count(ubid_import_item WHERE match_state IS NOT NULL)` | the moment one import runs |
| 1 | **Merge precision** — of proposals a human confirmed as the same product, the share the matcher ranked first. The floor that gates everything | `candidate_ids` + `decided_variant_id` | §5 item 5 |
| 2 | **Recall at fixed precision** — share of true matches the matcher surfaced *anywhere* in its candidate list, at the precision floor from ruling 7 | same, plus the §5.6 near-duplicate audit | §5 items 5–6 |
| 3 | **False-merge count: must be 0** — proposals a human accepted and later had to undo. Not a rate. §4.1's failure is not a thing to have a budget for | reversal records (do not exist — M-6) | with ruling 4 |
| 4 | **Duplicate-canonical rate** — the *accepted* cost of §4.3's bias. Expected to be non-zero and tracked, not minimised against metric 3 | near-duplicate audit over live titles | §5 item 6 |
| 5 | **Identifier coverage** — share of live variants carrying a validated GTIN (today: **0 of 250**). The leading indicator for metric 1, because Tier 1 is the only auto-grade tier | one `SELECT` (§1.2) | now |

**🔑 Metric 0 is the honest one to prioritize against today.** S-6 cannot be
scheduled on metrics 1–4 because none of them has a denominator, and §1.3 is why.
Metric 5 can be measured this minute, is the thing that actually gates Tier 1,
and — like ADR-010's F-30 — is catalogue work rather than algorithm work.

---

## 8. Sequence

**Phase A — make shadow mode honest (now, no rulings).** §5 items 1–4. Closes
M-1's hole in ADR-002 invariant 7, asserts the §1.1 safety property as a test,
and stops the two silent degradations (M-2, M-3).

**Phase B — produce something to measure (no rulings).** §5 items 5–7. The
near-duplicate audit (item 6) is the one that needs no import run at all and
should go first: it turns the live 50 titles into a labelled set today.

**Phase C — rulings.** §6, with Phase B's numbers in hand. Rulings 1, 2 and 5 are
unanswerable before Phase B; ruling 5 is partly answered already by §6.5's audit
of where price identity actually lives.

**Phase D — merge machinery, reversal first (blocked on Phase C).** Build the
un-merge before the merge. M-6 means both are absent, which is the right order
to be in: the reversal path S-6 forbids crossing without
(`UBID-MASTER-ROADMAP.md:140`) must ship ahead of the thing it reverses.

**Phase E — auto-merge, identifier tier only, if ruling 1 permits.**

**⛔ Not in scope:** any change to the frozen money core, to C-12's trigger, to
`apps/api/src/lib/ubid-shipping/` or `apps/api/src/api/vendor/shipping/`
(a separate review is live there), to ADR-002's frozen importer beyond M-1's
defect fix, to S-11 AI Store Scan, or to the department tree.

---

## 9. Status of this document

**DESIGN ONLY. No owner rulings. Nothing implemented, nothing migrated, nothing
committed.**

Under amendment rule 3 this ADR makes S-6's design exist in the repository. It
does **not** reproduce the memory-held design — that is unrecoverable and this
document does not claim otherwise (see Provenance). What it does claim is that
the *implementation* of the matcher was in the repository the whole time
(`matcher.ts`, §1.1) while the *design* was not, that the catalogue it is
supposed to match against has zero identifier coverage (§1.2), and that the 193
shared variants the roadmap counts were **seeded rather than matched** (§1.3) —
so the matcher has never run on anything now in this database.

Whether that is enough to promote S-6 from
`DESIGNED (UNVERIFIED — design not in this repository)` to `DESIGNED` is the
owner's call, not this document's. The roadmap is not amended here.
