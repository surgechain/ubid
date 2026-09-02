# ADR-002 — Seller CSV Import: frozen baseline and the invariants it establishes

**Status:** FROZEN by the owner, 2026-09-02.
**Baseline commits:** `e7ec45b` (engine) → `afc6577` (Seller Import Review UI) → `7a945a0` (review-screen fixes).
**Rule:** do not modify the importer unless a regression or security defect is found.

Supersedes nothing. Implements the policy approved in ADR-001 and the import
architecture revision 2.

---

## Why this is worth freezing

uBid's premise is that sellers compete on one product. That is only true if two
sellers who upload the same thing land on the *same* canonical product while
keeping their own price and their own stock. This baseline is the first point at
which that whole chain was demonstrated end to end through the real Seller
Center rather than asserted:

> seller A imports → canonical product created → seller B imports the same
> barcode → uBid recognises A's existing product → both attach offers → each
> keeps independent inventory and pricing → a buyer can purchase either or both,
> each at the correct price.

Evidence: seller A UI run 3/3, admin approval 4/4, seller B UI run 5/5, pricing
and checkout 8/8, tenant isolation 4/4 (panel) and 5/5 (API), regression 23/23,
catalogue restored to 5 sellers / 50 products / 1107 offers / 0 orders /
0 reservations / 0 reserved units.

---

## The invariants

These are the properties the freeze protects. Each names how it is enforced, so
a future change that breaks one fails a test rather than reaching production.

1. **One canonical product may carry many SellerOffers.** The offer is the unit
   of commerce; the product is shared. Enforced by the commit path attaching to
   an existing `product_variant` whenever a row matches.

2. **An exact GTIN/barcode match must never create a second canonical product.**
   Proven live: seller B's upload of `4800000123459` attached to seller A's
   product. Regression: the two-seller acceptance asserts exactly one variant
   carries that EAN.

3. **Seller pricing stays scoped by `offer_id`.** A `region_id` rule once made
   the dearest seller charge the cheapest seller's price. Enforced by regression
   check 20: every live offer price must carry exactly one `offer_id` rule.

4. **`price.rules_count` must equal the live `price_rule` count.** A price whose
   count lies never resolves and the storefront silently shows nothing.
   Enforced by regression check 21.

5. **Seller inventory remains independent.** Each offer carries its own
   inventory item and stock level; one seller selling out does not affect
   another's availability.

6. **Import jobs are tenant-isolated, and an unauthorised job returns 404.**
   Not 403 — the existence of another seller's job is itself tenant
   information. Enforced through both the API and a real panel session.

7. **The matcher stays in shadow mode.** It scores and explains; it never
   publishes. Every attachment is a seller decision recorded against the row.

8. **Genuinely new canonical products stay approval-gated.** Imported products
   are created `proposed` and reach the storefront only through
   `POST /admin/products/:id/confirm`.

9. **Valid GTIN/EAN/UPC data is preserved.** A barcode that passes its check
   digit is stored on the variant and the offer; a failing one is treated as
   absent rather than saved as a lie.

10. **Repeat imports are idempotent.** A seller holds at most one offer per SKU,
    so re-uploading the same file skips rather than duplicating or erroring.

11. **Importer acceptance must include a multi-seller checkout.** A pricing
    change can look correct in the catalogue and still charge the wrong seller's
    price; only a real checkout proves it.

---

## Operational requirements discovered while building this

### Build order: `packages/vendor` before `apps/vendor`

`apps/vendor` consumes `packages/vendor`'s **built `dist`**, not its source.
Editing `packages/vendor/src` and rebuilding only `apps/vendor` silently ships
the previous component — the page renders, looks correct, and contains none of
the change. Always:

```bash
cd packages/vendor && NODE_OPTIONS="--max-old-space-size=12288" bun run build
cd ../../apps/vendor && NODE_OPTIONS="--max-old-space-size=12288" bunx vite build
```

The heap flag is not optional on a 7 GB host: the default heap dies with
`ERR_WORKER_OUT_OF_MEMORY` part-way through and leaves a `dist` missing
`extension-targets.js`, which then fails the app build with a confusing
unresolved-import error.

### Inventory reservations are released by DELETE, not by `deleted_at`

Medusa recomputes `inventory_level.reserved_quantity` from **every** reservation
row it can see, ignoring `deleted_at`. Marking a reservation deleted therefore
does not release the stock: the column can be reconciled to look correct and the
next inventory write restores the old figure. This was found holding 38 units of
real stock across the catalogue behind 41 dead rows.

- Release with `ops/sql/release-orphan-reservations.sql` (hard delete, then
  recompute).
- `ops/sql/reconcile-inventory.sql` deliberately counts rows **without** the
  `deleted_at` filter, because that is the population Medusa counts.
- Regression check 19 asserts no `inventory_level` disagrees with its live
  reservations, so this drift cannot return unnoticed.

---

## Acceptance harness

Lives in `ops/acceptance/` and `ops/sql/` so the checks travel with the code.
`regression.py` is the gate (23 checks). The UI scripts drive the real Seller
Center with Playwright and require `SELLER_PASSWORD` in the environment — no
seller credential is committed.
