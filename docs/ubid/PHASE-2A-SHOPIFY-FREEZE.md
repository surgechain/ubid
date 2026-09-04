# Phase 2A — Shopify Connector — **PROVEN / FROZEN**

**Status:** FROZEN 2026-09-03. Approved by the owner on the evidence below.
**Scope closed:** one production-quality Shopify vertical slice. Nothing beyond it is started.

| | |
|---|---|
| Phase 2A acceptance | **35/35** (`ops/acceptance/shopify-phase2a.py`) |
| Marketplace regression | **24/24** (`ops/acceptance/regression.py`) |
| Connector commit | `d6c83b30` (30 files) |
| Frozen-core pricing fix | **`085caaa3`** |
| Sim launcher tracked | `667f8b32` |
| nginx vhost tracked | `c1376839` |

The connector feeds the frozen `ubid-import` pipeline — normalise → taxonomy → matcher →
review → commit. **There is no second Shopify pipeline.** CSV, Shopify and every future
channel share one path, so an improvement to matching or category mapping is inherited by
all of them.

---

## Invariants preserved permanently

1. Every SellerOffer on a shared variant retains its own price.
2. Editing seller A's price cannot delete or alter seller B's price.
3. An offer with zero prices can be repaired through the normal production workflow.
4. PH pricing stays keyed by `offer_id` — never `region_id`.
5. Shopify durable links stay idempotent.
6. Category mapping follows ADR-003; an external category can never create a uBid department.
7. The matcher stays shadow-mode unless separately authorised.
8. Connector OAuth/webhook routes stay proxied through `/ubid/`.
9. `packages/core` must be rebuilt before deployment — the runtime ships from `.medusa/server`.
10. SQL helpers in the acceptance suites fail closed on psql errors.
11. The regression check for a live offer without a valid price is permanent (check 22).

Invariants 1–3 are enforced behaviourally by acceptance test 6 against throwaway fixtures,
and observationally by regression check 22 against live data.

---

## Two deployment requirements — read before any deploy

### 1. `packages/core` ships from `.medusa/server`, not `src`

`packages/core/package.json` resolves `exports` to `./.medusa/server/src/...`. **An edit to
`packages/core/src` has no effect until the package is rebuilt.** The fix in `085caaa3` was
verified inert before rebuild and live after.

```
cd packages/core && bun run build      # NOTE: does `rm -rf .medusa` first — back it up
```

Any deployment that ships `packages/core` source without this step ships **the old
behaviour** while appearing to carry the fix. Test results taken before the rebuild are
vacuous.

### 2. `/ubid/` must be proxied to the API

The vhost proxies an explicit prefix list. Without `/ubid/`, the OAuth callback and every
Shopify webhook fall through to the storefront and 404 — the connector cannot function and
cannot be proven. Tracked at `ops/nginx/`, which is the source of truth; an edit made only
in `/etc` will be lost by a deploy.

```
location ^~ /ubid/ { proxy_pass http://127.0.0.1:9000; ... }
```

Verify: `/ubid/shopify/callback` must answer **302** (Express), not 307 → storefront.

---

## The defect this phase exposed

Every offer on a variant shares that variant's single `PriceSet`; sellers are distinguished
only by an `offer_id` price rule. `updateOffersWorkflow` passed **only the edited offer's
prices** to `updatePriceSets`, and that call replaces a set wholesale — `pricesToDelete` is
every existing price not passed back.

**One seller editing their own price hard-deleted every other seller's price row and
`price_rule` on the same product**, leaving the offer listed with no price. The seeded
catalogue carries 10 offers per variant.

Proven **through the production Seller Center route** (`POST /vendor/offers/:id`) with no
connector code in the path, so it was never connector-introduced. Before the fix: seller B's
₱1490 gone, `price_rule` rows `0`. After, same script and fixture shape: B survives at ₱1490
with its rule intact while A's own edit applies.

The fix reads the set's other prices and hands them back untouched. `rules` is omitted for
them deliberately — the pricing module only rewrites a price's rules when rules are supplied
— so each preserved price keeps the `offer_id` rule that gives a seller's price its identity.

The same file also threw on an offer with **zero** prices, so a seller could not add a price
back through the Seller Center (500). Fixed and verified.

**Regression check 20 cannot see this defect** — a destroyed price is simply absent, and the
surviving prices still each carry exactly one `offer_id` rule. Check 22 exists for that gap.
Its positive control is on record: it returned **4** while the damage existed and **0** after
repair.

---

## Connector defects found and fixed while proving the slice

- The commit route reached `sync.ts` through a **dynamic `import()`**, which bypasses the
  transpiler and hits Node's ESM resolver, where an extensionless specifier is unresolvable.
  Every commit 500'd and **no durable link was ever written**. Static import is the fix.
- `upsertLink` inferred `ON CONFLICT (source_id, external_variant_id)` against a **partial**
  unique index; Postgres refuses a partial index as arbiter without a matching predicate.
- **Releasing an override was self-undoing**: `applyRow` read the seller's own override value
  as fresh drift and re-pinned it immediately, so "Use the Shopify value again" could never
  take effect.
- A linker failure turned an already-successful commit into a 500; the error is now recorded
  against the job instead of misreporting the commit.

## Test-harness defects — a green line is not evidence

- Both suites' `sql()` **swallowed psql errors and returned `''`**, so test 14 asserted on
  `offer.status` — a column that has never existed — and read as an ordinary failure rather
  than a broken query. Both now raise.
- Test 20 counted credentials **seller-wide**, so residue from other runs contaminated it. It
  is now scoped to the redacted source's own credential, captured **before** uninstall —
  uninstall legitimately erases the token, so reading it afterwards would have passed while
  proving nothing.

---

## Test residue cleanup — 2026-09-03

Backup taken first: `~/backup-before-phase2a-cleanup-20260903-215453.sql.gz` (gzip verified).
Executed as a single transaction with abort guards that refuse to run if any order line, live
reservation, non-test import source, or CSV-lane job is implicated. None were.

| Entity | Before | After |
|---|---|---|
| products (live) | 60 | **50** |
| Kestrel test products | 10 | 0 |
| test variants | 10 | 0 |
| test offers | 20 | 0 |
| test prices / price sets | 20 / 10 | 0 |
| test inventory items | 20 | 0 |
| `ubid_import_source` | 28 | 0 |
| `ubid_import_job` | 37 | 0 |
| `ubid_import_item` | 36 | 0 |
| `ubid_source_link` | 14 | 0 |
| `ubid_webhook_event` | 40 | 0 |
| `ubid_secret` | 20 | 0 |
| `ubid_import_event` | 183 | 0 |

Seeded marketplace data untouched: **50 products, 1107 live offers, 250 variants, 13
top-level departments, 59 orders**. Every orphan check returns 0 (prices without a price set,
rules without a price, offers without a variant, variants without a product, inventory levels
without an item, link rows pointing at deleted entities). Regression re-run after cleanup:
**24/24**, product listing back to **count=50**.

⚠️ **Acceptance runs create residue by design** — each run creates a `Kestrel Trail Runner
<timestamp>` product, two SellerOffers, and Shopify source rows per seller. Clean up after
future runs or acceptance evidence becomes progressively harder to trust.

---

## Not started

Shopee · WooCommerce · AI Store Scan · Flash Deals · Make an Offer · Wanted · Copilot.

The next step is selected from the master roadmap, not chosen ad hoc.
The master roadmap is [`UBID-MASTER-ROADMAP.md`](./UBID-MASTER-ROADMAP.md).
