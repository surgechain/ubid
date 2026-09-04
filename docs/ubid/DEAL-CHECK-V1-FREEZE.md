# Deal Check V1 + uBid Seller Center — **PROVEN / FROZEN**

**Status:** FROZEN 2026-09-04. Approved by the owner on the evidence below.
**Baseline commit:** `9b58817c` — the merchant-operable Deal Check V1.
**Scope closed:** single-SellerOffer Deal Check, end to end, seller-operable. Nothing beyond it is started.

| | |
|---|---|
| Seller Center acceptance (real deployed panel) | **18/18** |
| Deal Check acceptance | **28/28** |
| PriceProposal acceptance | **34/34** |
| Marketplace regression | **26/26** |
| Shopify Phase 2A | **39/39** |
| **Total** | **145 assertions, zero failures** |
| Catalogue at freeze | 50 products / 1,107 offers / 250 variants, zero residue |
| Design of record | ADR-006 rev 2 (`076b8ead`) |
| Deal Check V1 backend + buyer UX | `b4c9af63` |
| Seller Center + bargaining controls | `9b58817c` |

The stack is three deliberately separate layers plus the primitive beneath them:

`SellerOffer` → `PriceProposal` → `Bargaining Mandate` → `Automated Bargaining Engine` → `Deal Check V1`

The engine is a pure function: it writes nothing and composes no sentences. Deal Check words the
outcome and never sees a mandate. PriceProposal executes and never asks who authorised it.

---

## Invariants preserved permanently

1. **uBid Seller Center** branding is user-facing. Mercur/Medusa names remain internal implementation
   detail only — no global rename.
2. **A threshold is not delegation.** Saving a minimum price leaves `authority_mode = none` and
   authorises nothing.
3. **Automated bargaining requires an explicit authority grant** with acknowledgement, stamped
   (`granted_at`).
4. **The seller minimum is private.** It is never returned to the buyer or to the Deal Check
   presentation layer.
5. **Pause semantics:** pausing stops new negotiations and never revokes an accepted entitlement
   before its own expiry.
6. **Mandate history is immutable.** Editing supersedes; a negotiation stays pinned to the version
   under which it opened, and an outstanding counter is honoured across a floor change.
7. **Per-listing seller ownership is enforced** on every vendor mandate route (`assertOwnsOffer`).
8. **A cross-seller mandate write returns 404** and leaves zero stray mandates.
9. **No internal terminology reaches the buyer** — no "proposal", "mandate", "ladder" or "engine" in
   any buyer-facing surface. The acceptance suite fails if one leaks.
10. **Buy Now stays dominant**; *Try a better price* stays secondary.
11. **The effective price is a ceiling.** Bargaining may only improve what the buyer can already pay;
    an offer above a live promotion returns ALREADY_BETTER and creates no proposal.
12. **The counter is a function of (effective price, round, mandate) — never of the buyer amount**, so
    probing reveals the ladder and never the floor. No jitter.
13. All existing PriceProposal, pricing and checkout invariants hold: no buyer-supplied price is
    trusted at checkout, the executable price is server-derived, and there is no cross-seller price
    mutation or entitlement leakage.

---

## Deployment invariant — Seller Center

`/seller` is served from **`apps/vendor/dist`**, mounted by the vendor-ui plugin in `medusa-config.ts`.

**Build order is mandatory: `packages/vendor` FIRST, then `apps/vendor`** — the app consumes the
package dist. Rebuilding only the app ships nothing.

### Build trap — verify before trusting an app build

`bun run build` in `packages/vendor` **may OOM during declaration generation on this box**. `tsup`
completes and emits JS, so the build *looks* partially successful, but `generate:targets` never runs
and `dist/extension-targets.js` is left missing — which then fails the app build.

**Verify `packages/vendor/dist/extension-targets.js` exists before trusting any app build.**
If it is missing, run `bun run generate:targets` on its own to recover.

Pages are added through the panel's own documented convention —
`apps/vendor/src/routes/<path>/page.tsx` with an exported `config: RouteConfig`.
**Extend the Seller Center; never fork it.**

---

## Authorization defect found and closed by this lane

A seller could `POST` a bargaining mandate scoped to **another seller's listing**. It was never
consulted — authority resolves from the offer's own seller — so no price could move, but the write
should have been refused.

The test lesson is the more valuable half: the earlier test passed while this was happening, because
it asserted only that the victim's mandate was unchanged rather than that the write was **rejected**.
An assertion about the victim is not an assertion about the boundary.

---

## Explicitly NOT started

- **ADR-007 — Deal Check V2, Best Executable Deal Across Sellers.** Recorded, not started. Needs
  rulings on seller fairness/consent, abuse economics at N×, entitlement hygiene and whether the
  savings claim is defensible.
- Wanted · Flash Deals backend · Copilot · AI Store Scan · Shopee · WooCommerce.
- Store-level mandate default (the schema supports it via nullable `offer_id`); per-listing shipped.
- `NET_MARGIN` floors — architected for via `policy_kind`, not built. The cost-basis data does not exist.

Bargaining is **sufficient**. The next phase is an owner-selected item from the master roadmap
([`UBID-MASTER-ROADMAP.md`](./UBID-MASTER-ROADMAP.md)), not a
further negotiation feature.
