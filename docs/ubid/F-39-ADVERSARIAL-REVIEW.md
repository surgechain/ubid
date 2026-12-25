# F-39 · Adversarial review of the seller-isolation fix (`8fdef7c0`)

**Status** `REVIEW RECORD` · **Date** 2026-12-25 · **Reviewer** independent, different model family

Commissioned under the owner's Tier-A requirement that authorization work receive a
different-family review. Verdict: **no exploitable cross-seller write or read.** The
findings below are hardening gaps, one inaccurate claim in the commit message, and test
weaknesses — recorded because the gap between what a commit *claims* and what the code
*guarantees* is the thing this lane keeps being bitten by.

---


Verdict: no exploitable cross-seller write or read found. The fix holds in production because
(a) the PK is now (seller_id, variant_id) and seller_id comes from a validated identity, and
(b) Medusa's ApiLoader (framework 2.18.0, dist/http/router.js) merges middlewares from every
source dir (app `src/api` + each plugin's `api`) and RoutesSorter orders wildcard middlewares
("/vendor/*") before static routes, so core's `authenticate` + `ensureSellerMiddleware` run
before apps/api's handler. Findings below are hardening gaps, inaccurate claims, and test
weaknesses — none is a live bypass.

## Findings (ranked)

### M1 — MEDIUM — "SQL scope" claim is false; the ownership check lives in the handler
- route.ts:60-67 is the only place `variantsOfferedBySeller` is called. `upsertVariantShipping`
  (repo.ts:170) and `applyImportedShipping` (repo.ts:272) write unconditionally. The commit
  message and the repo.ts header ("a caller that forgets cannot widen it") describe a guarantee
  the code does not provide. Today no other caller exists (grep: only route.ts and tests), so
  not exploitable; but wiring the Shopify connector to `applyImportedShipping` would bypass it.
- Impact if forgotten: a seller writes a row for a variant they do not offer, under their OWN
  seller_id — not a cross-seller overwrite (PK prevents that). So the check is defence in depth.
- Fix: make the write itself conditional:
  `INSERT ... SELECT :s,:v,... WHERE EXISTS (SELECT 1 FROM offer WHERE seller_id=:s AND variant_id=:v AND deleted_at IS NULL) ON CONFLICT ...`
  and throw MeasurementRejected when `rows.length === 0`; or call `variantsOfferedBySeller`
  inside `upsertVariantShipping`. Alternatively correct the comments.

### M2 — MEDIUM — Integration suite cannot tell "middleware ran" from "header trusted"
- `sellerIdFrom` (lib/ubid-import/seller.ts:9) falls back to the raw `x-seller-id` header.
  Every assertion in variant-measurement-isolation.spec.ts sends a valid bearer + matching
  header, so all 5 pass identically whether or not `ensureSellerMiddleware` executed. The
  suite therefore does not prove the identity half of the fix. (Production is fine — verified
  via ApiLoader/RoutesSorter — but the proof is missing.)
- Fix: add (1) B's bearer + `x-seller-id: a.sellerId` → expect 401 and no row; (2) no bearer,
  header only → 401; (3) optional: assert the 400 branch is unreachable.

### M3 — MEDIUM (hardening) — header fallback is a latent authority grant
- Same line. In production `ensureSellerMiddleware` sets `seller_context.seller_id` to the
  header it just validated, so the fallback is dead code. It becomes live the moment this
  route is exempted (AUTHENTICATE=false scan in core/utils/scan-unauthenticated-routes.ts
  scans `<cwd>/src/api/vendor`, i.e. apps/api in prod), moved under a sellerless matcher, or
  mounted in a harness without core. Then an unauthenticated caller picks any seller_id and
  passes M1's check if that seller offers the variant.
- Fix: for write routes use `req.seller_context?.seller_id ?? null` and return 401 when absent.

### L1 — LOW — CHECK permits NULL source_ref on SELLER rows
- Migration line ~49: `source <> 'SELLER' OR source_ref = seller_id`. `NULL = x` is NULL,
  which CHECK accepts. Repo tests write exactly this (`source:"SELLER"` without source_ref).
  Route always stamps source_ref, so not reachable via HTTP.
- Fix: `source <> 'SELLER' OR (source_ref IS NOT NULL AND source_ref = seller_id)`.

### L2 — LOW — seller_id NOT NULL accepts ''
- Only the JS guard (repo.ts:173) refuses falsy. DDL should too:
  `CONSTRAINT ubid_vs_seller_nonblank_ck CHECK (length(btrim(seller_id)) > 0)`.

### L3 — LOW — shipping-db.unit.spec.ts tests the pre-fix schema
- apps/api/src/lib/ubid-shipping/__tests__/shipping-db.unit.spec.ts:82 applies only
  2026-09-04 and inserts rows without seller_id (lines 102, 109, 118). The DDL suite no longer
  exercises the table as deployed. Fix: apply the 2026-12-25 migration there and add seller_id.

### L4 — LOW — weak assertion
- repo-db.unit.spec.ts "source_ref cannot name a seller other than the row's owner" uses
  `.rejects.toThrow()` with no matcher; any error satisfies it. Use
  `.rejects.toThrow(/ubid_vs_seller_source_ref_ck/)`.

### L5 — LOW — unbounded batch / unvalidated enum → 500s, not 400s
- route.ts:46-47 accepts any array length (one `ANY(array)` query — minor DoS); `package_type`
  and non-integer measurements reach pg and surface as 500 via CHECK/type errors. Cap the
  batch (e.g. 500) and validate `package_type` against the enum.

### Adjacent (pre-existing, out of scope)
- apps/api/src/api/middlewares.ts:48 `requireOperationalSeller` reads only the raw header and
  `next()`s when absent, so a session-selected (no-header) seller skips the operational gate.
- `ON CONFLICT ... DO UPDATE` does not reset `verified_at`; a re-measured row keeps a stale
  verification (pickup addresses already handle this correctly, repo.ts:126).

## Categories tested with no finding
1. Bypass of ownership check: grepped every caller of upsertVariantShipping /
   applyImportedShipping / fromShopifyVariant / direct `ubid_variant_shipping` SQL — only
   route.ts (guarded) and tests. No workflow/subscriber touches the table. GET is read-only and
   seller-scoped. PUT/PATCH/DELETE: no handlers.
2. SQL scope: all SQL parameterised (knex 3.2.10 `replaceKeyBindings` passes arrays to
   `client.parameter` unexpanded → pg text[]; test shim mirrors this). variant_id as
   number/bool/object → serialised, no match, `Set.has` is strict → 403. Nested array → pg
   error → 500 (fail-closed). null/0/"" → 400. Duplicate owned+unowned → whole batch 403.
3. Identity: header ≡ validated seller_context in every prod path (middleware prefers header,
   then session). Duplicate headers join as "a, b" → membership lookup fails → 401.
   `unlessBaseUrl` patterns do not match this path; no AUTHENTICATE=false in apps/api vendor.
4. CHECK/source: `source` and `source_ref` are hard-coded in the handler; body cannot set
   either. Non-SELLER sources only via code paths with no HTTP exposure.
5. Migration: transactional; `ADD COLUMN IF NOT EXISTS` → row guard → `SET NOT NULL` → re-key;
   PK name matches live DB (`ubid_variant_shipping_pkey`, verified); idempotent on re-run;
   with rows present it raises and rolls back. Live table has 0 rows. Deploy-order mismatch in
   either direction fails closed (NOT NULL violation / ON CONFLICT without unique → error).
6. Audit: seller_id from validated context, source_ref = seller_id, created_at preserved on
   update. Only gap is L1 (NULL ref).

Live DB (SELECT-only): offer has seller_id/variant_id/deleted_at as the query expects; 1107
live offers, 250 variants, 193 multi-seller — matches the commit's numbers.
