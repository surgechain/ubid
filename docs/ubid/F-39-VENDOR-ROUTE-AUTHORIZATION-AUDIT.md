# F-39 · Vendor route authorization audit — cross-seller writes

**Status** `AUDIT RECORD` · **Date** 2026-12-25 · **Engine** Foundation / Security

**Why this file is in the repository.** The master roadmap's F-39 card originally deferred
its table of findings to a path that existed only in an agent scratchpad. That is exactly
the defect F-26 recorded and F-40 was opened to hunt: a document citing a document that
is not there. The audit body is therefore carried here, in the repo, verbatim.

**Method.** Read-only. Every `route.ts` under both vendor trees enumerated; every write
handler given a verdict. The defect class under test is NOT header spoofing — core's
`ensureSellerMiddleware` (`packages/core/src/api/vendor/middlewares.ts`, matcher
`/vendor/*`) validates `x-seller-id` against `seller_member`, so the caller's identity is
sound. The class is: **a route resolves a legitimate seller id, then fails to check that
the resource it writes belongs to that seller.**

---


Audit date: 2026-12-25. Scope: cross-seller write authorization (IDOR) on every vendor route.
Read-only audit. No file modified, nothing committed, no DB writes.

## 1. Enumeration

| Location | route.ts files | Write handlers (POST/PUT/PATCH/DELETE) |
|---|---|---|
| `apps/api/src/api/vendor/**` (uBid's own) | **25** | 18 |
| `packages/core/src/api/vendor/**` (Mercur upstream) | **171** | 157 |
| **Total** | **196** | **175** |

### Verdict counts (write handlers)

| Verdict | uBid (`apps/api`) | Core (`packages/core`) | Total |
|---|---|---|---|
| OK | 18 | 143 | **161** |
| VULNERABLE | 0 | 14 | **14** |
| NEEDS REVIEW | 0 | 0 | **0** |

Every vendor route in both trees was enumerated and every write handler given a verdict. There are
no unresolved routes. **All 14 cross-seller write findings are in Mercur upstream core; uBid's own
25 routes are clean**, including the known shipping-variants defect, which is correctly fixed in
code — though its migration is not applied to the live database (section 6).

## 2. Premise verification (the defect class, not header spoofing)

Verified before auditing, since the whole audit rests on it:

- `packages/core/src/api/utils/ensure-seller-middleware.ts:24-33` — rejects a request with no
  `x-seller-id` (or session seller) as `NOT_ALLOWED`.
- `:38-57` — looks up `seller_member` by `(seller_id, member_id)` and rejects
  "You are not a member of this seller account" when empty.
- `:61-65` — sets `req.seller_context`.
- Registered on matcher `/vendor/*` at `packages/core/src/api/vendor/middlewares.ts:90-103`.

So the seller id is authenticated. **The residual risk class is a route that resolves a
legitimate seller id and then fails to check the TARGET RESOURCE belongs to it.**

One escape hatch exists and was checked: `unlessBaseUrl(sellerlessRoutes, ensureSellerMiddleware)`
skips the middleware for routes declaring `export const AUTHENTICATE = false`
(`packages/core/src/api/utils/scan-unauthenticated-routes.ts:33-43`). Exactly one route in either
tree declares it — `packages/core/src/api/vendor/feature-flags/route.ts:4` — and it is GET-only,
returning no seller-scoped data. **No uBid vendor route escapes the middleware.**

uBid's own middleware file `apps/api/src/api/middlewares.ts` registers only
`requireOperationalSeller` on `/vendor/*` (a seller-status gate, not an ownership gate) plus two
body-parser and one carrier-validation entry. Confirmed: **uBid routes get no ownership middleware
and must each enforce ownership in the handler.**

## 3. uBid's own routes — `apps/api/src/api/vendor/**` (all 25, exhaustive)

All 25 resolve the seller via `sellerIdFrom(req)`
(`apps/api/src/lib/ubid-import/seller.ts:9`) — i.e. every single uBid route is a hand-rolled
resolution rather than core's middleware, which is why this set was audited line by line.

### 3a. Write handlers (18)

| Route | Method | file:line | Verdict | Attack | Fix |
|---|---|---|---|---|---|
| `/vendor/shipping/variants` | POST | `shipping/variants/route.ts:59-66` | **OK** (the known, now-fixed defect) | — | — |
| `/vendor/shipping/pickup-addresses` | POST | `shipping/pickup-addresses/route.ts:33` | OK | — | — |
| `/vendor/shipping/pickup-addresses/:id` | POST | `shipping/pickup-addresses/[id]/route.ts:19` | OK | — | — |
| `/vendor/bargaining-mandate` | POST | `bargaining-mandate/route.ts:56` | OK | — | — |
| `/vendor/bargaining-mandate/pause` | POST | `bargaining-mandate/pause/route.ts:19` | OK | — | — |
| `/vendor/imports` | POST | `imports/route.ts:33-37` | OK | — | — |
| `/vendor/imports/:id/commit` | POST | `imports/[id]/commit/route.ts:14-16` | OK | — | — |
| `/vendor/imports/:id/items/:itemId` | POST | `imports/[id]/items/[itemId]/route.ts:23-29` | OK | — | — |
| `/vendor/price-proposals/:id/accept` | POST | `lib/ubid-proposals/service.ts:110` | OK | — | — |
| `/vendor/price-proposals/:id/counter` | POST | `lib/ubid-proposals/service.ts:152` | OK | — | — |
| `/vendor/price-proposals/:id/decline` | POST | `lib/ubid-proposals/service.ts:185` | OK | — | — |
| `/vendor/price-proposals/policy` | POST | `lib/ubid-proposals/policy.ts:47-65` | OK (see note P1) | — | — |
| `/vendor/shopify/connect` | POST | `shopify/connect/route.ts:26-31` | OK | — | — |
| `/vendor/shopify/sources/:id` | DELETE | `shopify/sources/[id]/route.ts:26` | OK | — | — |
| `/vendor/shopify/sources/:id/sync` | POST | `shopify/sources/[id]/sync/route.ts:16` | OK | — | — |
| `/vendor/shopify/sources/:id/import` | POST | `shopify/sources/[id]/import/route.ts:20` | OK | — | — |
| `/vendor/shopify/links/:linkId/override` | POST | `shopify/links/[linkId]/override/route.ts:33-35` | OK | — | — |
| `/vendor/shopify/links/:linkId/release` | POST | `shopify/links/[linkId]/release/route.ts:29-31` | OK | — | — |

**How ownership is enforced, per mechanism:**

- **SQL scope in the repo layer (the strongest form — the handler cannot forget it):**
  - `variantsOfferedBySeller` (`lib/ubid-shipping/repo.ts:230-240`) — `offer WHERE seller_id = :s
    AND variant_id = ANY(:ids)`; the route authorizes the whole batch before writing any of it
    (`shipping/variants/route.ts:58-66`) and refuses with 403 + `refused_variant_ids`. Backstopped
    by `upsertVariantShipping` rejecting a null `seller_id`
    (`repo.ts:173-178`) and by the table's primary key, migrated to `(seller_id, variant_id)` in
    `ops/migrations/2026-12-25-ubid-variant-shipping-seller-scope.sql:39`. The grain fix is what
    makes a cross-seller overwrite structurally impossible, not just checked.
  - `updatePickupAddress` (`repo.ts:89-97`) — `WHERE id = :id AND seller_id = :s`, returns null →
    route answers 404 rather than 403, so existence is not leaked.
  - `findSource` (`lib/ubid-shopify/sources.ts:21-28`) — `WHERE id=:id AND ... AND seller_id=:s`;
    covers all four `shopify/sources/:id*` routes.
- **Explicit guard before the write:** `assertOwnsOffer`
  (`lib/ubid-bargain/mandate.ts:23-34`) — reads `offer.seller_id` and throws 404 on mismatch;
  called by both bargaining-mandate writes. `putMandate`/`setPaused` are additionally
  seller-scoped (`mandate.ts:72, 140-145`).
- **Ownership-checked parent + seller-scoped child query:** the imports routes check the job
  (`WHERE id=:id AND seller_id=:s`) and then `commitJob` selects items with
  `WHERE job_id = :j AND seller_id = :s` (`lib/ubid-import/commit.ts:64-67`); the item-decision
  route joins through the job (`JOIN ubid_import_job j ON j.id = i.job_id WHERE ... j.seller_id=:s`).
- **Service-layer actor check:** `accept`/`counter`/`decline` each compare
  `p.seller_id !== actor.id` → `ProposalError(404, "Offer not found.")`
  (`lib/ubid-proposals/service.ts:110, 152, 185`).
- **Direct seller-scoped SELECT on the link row:** both `shopify/links/:linkId/*` routes read
  `ubid_source_link WHERE id=:id AND seller_id=:s` and 404 on miss, then write only via
  `link.seller_offer_id` taken from that verified row. Link rows are additionally partitioned by
  source (`uq_ubid_source_link_external` on `(source_id, external_variant_id)`,
  `ops/migrations/2026-09-03-ubid-shopify-connector.sql:90-91`), and the source is seller-owned.

### 3b. Read handlers (12) — all seller-scoped

`bargaining-mandate` GET (`:14` assertOwnsOffer), `bargaining-mandate/history` GET (`:18` +
`WHERE seller_id = :s`), `bargaining-mandate/listings` GET (`:31` `o.seller_id = :s`),
`imports` GET (`:151`), `imports/:id` GET (`:11`), `imports/:id/items` GET (`:15-17` job check),
`price-proposals` GET (`listForSeller` + `:27`), `price-proposals/policy` GET (`:15`),
`shipping/pickup-addresses` GET (`:23`), `shipping/variants` GET (`:37`, deliberately scoped —
the comment at `:35-36` records that the unscoped count previously leaked how many other sellers
had measured a variant), `shopify/links` GET (`:35` `l.seller_id = :s`), `shopify/sources` GET
(`:25`), `shopify/sources/:id` GET (`:10` findSource, and strips `credentials_ref` at `:12`).

### 3c. uBid non-blocking observations (not vulnerabilities)

- **P1 — `price-proposals/policy` POST does not call `assertOwnsOffer`.**
  `apps/api/src/api/vendor/price-proposals/policy/route.ts:26` passes a caller-supplied `offer_id`
  straight to `upsertPolicy`, unlike the sibling bargaining-mandate route which guards it
  (`bargaining-mandate/route.ts:56`). **Not exploitable:** `upsertPolicy` keys every read and write
  on `seller_id` (`lib/ubid-proposals/policy.ts:49, 64-65`), the table is uniquely indexed on
  `(seller_id, offer_id)` (`ops/migrations/2026-09-04-ubid-price-proposal.sql:77-78`), and
  `resolvePolicy` is always called with the *offer's own* `seller_id` at
  `lib/ubid-proposals/service.ts:43`. A foreign `offer_id` therefore writes an inert row under the
  attacker's own seller_id that only the attacker can ever read. Worth adding the guard for
  consistency and to stop junk rows, but it is not a cross-seller write.
- **P2 — fail-open argument shape.** `findSource(knex, req.params.id, sellerId ?? undefined)` is
  called in four routes (`sources/[id]/route.ts:10,26`, `sync/route.ts:16`, `import/route.ts:20`,
  `links/[linkId]/release/route.ts:59`). If `sellerId` were ever null the seller filter is *dropped
  entirely* (`sources.ts:25`) rather than matching nothing. Currently unreachable — those same four
  routes are the ones that omit the `if (!sellerId)` guard, but `ensureSellerMiddleware` guarantees
  a seller id on `/vendor/*`. Defense-in-depth only: make the parameter required, or have
  `findSource` throw on a falsy seller id, so the safety does not depend on a middleware two
  packages away. (Contrast the `knex.raw` routes, which bind `seller_id = NULL` and correctly match
  zero rows.)
- **P3 — `relink` accepts any canonical variant id.**
  `imports/[id]/items/[itemId]/route.ts:34-36, 96` lets a seller point their own import row at an
  arbitrary `variant_id` with no check that the variant relates to their row. This is the intended
  shared-canonical-catalogue matching behaviour and creates an offer owned by the caller, so it is
  not a cross-seller write; the residual risk is catalogue pollution (attaching a listing to an
  unrelated product), which is a data-quality concern, not an authorization one.

---

## 4. Mercur upstream routes — `packages/core/src/api/vendor/**` (171 route files)

Core's enforcement is **in the handler**, not the middleware: `middlewares.ts` per resource
carries body/query validation plus RBAC `policies`. **An RBAC `policies` entry is not an ownership
check** — it asks "may this member delete campaigns at all", never "is this campaign theirs".
Ownership comes from a per-resource validator (`validateSellerOffer`, `validateSellerCampaign`,
`validateSellerReturn`, …) that joins the resource's `*_seller` link table on `seller_id`, or from
a named middleware (`assertSellerOwnsOrderInParam`, `ensureSellerIdParamMiddleware`).

Where that pattern is followed it is genuinely sound, and the majority of core is. **14 write
routes break it.** Every finding below was independently re-read and confirmed in the source.

### 4a. VULNERABLE — cross-seller WRITE (14)

Ordered by severity.

| # | Route | Method | file:line | Attack | Minimal fix |
|---|---|---|---|---|---|
| 1 | `/vendor/inventory-items/location-levels/batch` | POST | `inventory-items/location-levels/batch/route.ts:10-23` | **No ownership check of any kind.** The handler never references `seller_context` and imports no validator; `create`/`update` carry caller-supplied `inventory_item_id` + `location_id` and `delete` is a list of raw `inventory_level` ids, all passed straight to `batchInventoryItemLevelsWorkflow` (`:16-23`). Seller A sets any competitor's `stocked_quantity` to 0 (silent marketplace-wide stockout), inflates it to force oversells, or deletes their levels outright — any number of sellers in one request. | Validate every id before the workflow: `validateSellerInventoryItem` for each distinct `inventory_item_id`, `validateSellerStockLocation` for each `location_id`, and resolve each `delete` level id to its item and validate that. |
| 2 | `/vendor/inventory-items/:id/location-levels/batch` | POST | `inventory-items/[id]/location-levels/batch/route.ts:21` | The item is validated (`:17`) and `create`/`update` are correctly re-stamped with `inventory_item_id: id` (`:25, :30`) — but `delete` is forwarded raw (`:21`) and holds `inventory_level` ids deleted by id with no item scoping. A posts to **their own** item with `{"delete":["<B's level id>"]}` and wipes seller B's stock levels. | Resolve each `delete` id to its `inventory_level` and require `inventory_item_id === id` before running the workflow. |
| 3 | `/vendor/products/:id` | DELETE | `products/[id]/route.ts:92-103` | No ownership check; `created_by: sellerId` (`:101`) is only an authorship stamp. `productEditDeleteProductWorkflow` sets `auto_confirm: products[0]?.status === ProductStatus.DRAFT` (`workflows/product-edit/workflows/product-edit-delete-product.ts:51`), so a DELETE aimed at another seller's **draft** product **bypasses the approval queue entirely and hard-deletes it immediately** — even with `product_request` enabled. Non-draft targets are queued for an operator to approve. | `await ensureSellerOwnsProduct(req.scope, req.seller_context!.seller_id, [req.params.id])` before the workflow — the validator already exists at `products/helpers.ts:61`. |
| 4 | `/vendor/products/:id/variants/:variant_id` | DELETE | `products/[id]/variants/[variant_id]/route.ts:74-88` | Two unchecked ids: the product is not verified as the caller's, **and `variant_id` is never verified to belong to `:id`**. The `remove` op never loads the variant; apply calls `deleteProductVariantsWorkflow` on the raw id. A passes any product plus **any canonical variant id in the marketplace**. The GET in the very same file filters `{ id: variant_id, product_id: id }` (`:22-26`) — the pairing check the writes omit. | `ensureSellerOwnsProduct` on `:id`, then re-query the variant with `filters: { id: variant_id, product_id: id }` and 404 on miss, exactly as the GET does. |
| 5 | `/vendor/products/:id/variants/:variant_id` | POST | `products/[id]/variants/[variant_id]/route.ts:38-61` | Same two unchecked ids. A rewrites any canonical variant's sku, barcode, options and images — on a marketplace where 193 of 250 variants are shared across 2-5 sellers, this corrupts the listing every one of those sellers sells against. | As #4. |
| 6 | `/vendor/price-lists/:id/prices/batch` | POST | `price-lists/[id]/prices/batch/route.ts:46` | `validateSellerPriceList` (`:46`) covers only the parent `:id`; per-item `update[].id` and `delete[]` price ids pass through unvalidated (`:50-51`, `:57-62`). A creates a throwaway price list, then deletes B's price-list prices by id, or `update`s them — `normalizePrices` force-sets `price_list_id` to the attacker's list while keeping the supplied row id, so A both reprices B's price and **reparents the row into A's own list**. | Load `update[].id ∪ delete[]` via `query.graph({ entity: "price", filters: { id: ids, price_list_id: id } })` and 404 any id not returned — mirroring `assertOfferPriceOwnership`, which already does exactly this for offers. |
| 7 | `/vendor/shipping-options/:id/rules/batch` | POST | `shipping-options/[id]/rules/batch/route.ts:27` | `validateSellerShippingOption` (`:27`) proves only that the caller owns the option in the path. `create` is pinned with `shipping_option_id: id` (`:33`) but `update` (`:35`) and `delete` (`:36`) are forwarded raw, and the workflow does no parent check. A posts to their own option with `{"delete":["<B's rule>"]}` and deletes or rewrites the rules on B's shipping options — changing when B's shipping shows and at what price. | Query `shipping_option_rule` for every id in `update`/`delete` and 404 unless each row's `shipping_option_id === req.params.id`. |
| 8 | `/vendor/products/:id` | POST | `products/[id]/route.ts:63-79` | No ownership check; `created_by: sellerId` (`:75`) is only an authorship stamp. A stages a `product_change` against B's product — title, status, handle, categories, sales channels. With `product_request` on (default `true`, `feature-flags/product-request.ts:5`) it lands in the approval queue attributed to A and is applied if an operator approves; with it off (as in `integration-tests/.env.test:20`) it applies verbatim. | `ensureSellerOwnsProduct` before the workflow. |
| 9 | `/vendor/products/:id/variants` | POST | `products/[id]/variants/route.ts:33` | A adds an arbitrary variant (title, sku, options, prices) to B's product via the unchecked `product_id = req.params.id`. | `ensureSellerOwnsProduct` before the workflow. |
| 10 | `/vendor/products/:id/attributes/batch` | POST | `products/[id]/attributes/batch/route.ts:20-22` | `sellerId` is used only as `created_by` (`:21`). A sends `{add, remove, update}` against B's product id; the workflow loads the product by id alone and the batch rewrites or strips B's attribute values. | `ensureSellerOwnsProduct` before `productEditUpdateAttributesWorkflow`. |
| 11 | `/vendor/sales-channels/:id/products` | POST | `sales-channels/[id]/products/route.ts:18-30` | **Asymmetric check:** `ensureSellerOwnsProducts` is called with `add ?? []` only (`:18-22`); `remove` goes unchecked into the workflow (`:28`). No `sales_channel_seller` link exists (confirmed against `packages/core/src/links/`), so sales channels are marketplace-global and every seller can reach the storefront channel id. A posts `{"remove":["<all of B's products>"]}` and **delists seller B from the storefront**. | `ensureSellerOwnsProducts(req.scope, sellerId, remove ?? [])` alongside the existing `add` check. |
| 12 | `/vendor/collections/:id/products` | POST | `collections/[id]/products/route.ts:10-27` | Neither `:id` nor the product ids in `add`/`remove` are checked — the handler imports no validator and never references `seller_context`. No `collection_seller` link exists, so collections are marketplace-global. A clears B's products out of a merchandised collection, or injects them into one of A's choosing. | `ensureSellerOwnsProduct(req.scope, sellerId, [...add, ...remove])` before the workflow. |
| 13 | `/vendor/customer-groups/:id/customers` | POST | `customer-groups/[id]/customers/route.ts:17-29` | The group is validated (`:17-21`) but the caller-supplied customer ids in `add`/`remove` are not (`:26-27`) — **asymmetric with the mirror route** `customers/[id]/customer-groups/route.ts:20,25`, which validates both sides. A adds another seller's customers to A's own group, then reads them back via `GET /vendor/customer-groups/:id?fields=customers.email` (the retrieve route does not filter the `customers` relation). **This is a write that becomes a cross-seller PII leak**, and it also subjects B's customers to A's group-targeted price lists and promotions. | `validateSellerCustomer` (`customers/helpers.ts`) for each id in `[...add, ...remove]`. |
| 14 | `/vendor/inventory-items/:id/location-levels` | POST | `inventory-items/[id]/location-levels/route.ts:46-57` | The item is validated (`:46`) and `inventory_item_id` forced (`:53`), but `...req.validatedBody` spreads a caller-supplied `location_id` with no `validateSellerStockLocation` — the validator used on every `stock-locations/*` write. A plants their own stock inside B's warehouse, polluting B's location-scoped reservations, fulfillment and inventory reporting. (Writes A's own row into B's location rather than mutating B's data, hence last.) | `await validateSellerStockLocation(req.scope, sellerId, req.validatedBody.location_id)` before the workflow. |

### 4b. OK — ownership enforced (143 write handlers / resources)

Confirmed sound, with the mechanism verified per resource rather than assumed from the name:

- **Link-table join validators** (the dominant correct pattern): `validateSellerOffer`
  (`offers/helpers.ts:36`), `validateSellerCampaign` (`campaigns/helpers.ts:127-130`),
  `validateSellerPromotion` (`promotions/helpers.ts:49-67`), `validateSellerOrder`
  (`orders/helpers.ts:21-28`), `validateSellerReturn` (`returns/helpers.ts:9`),
  `validateSellerClaim` (`claims/helpers.ts:31`), `validateSellerExchange`
  (`exchanges/helpers.ts:31`), `validateSellerPriceList` (`price-lists/helpers.ts:16-25`),
  `validateSellerPayoutAccount` (`payout-accounts/helpers.ts:16-23`), `validateSellerReview`
  (`reviews/helpers.ts:18-25`), `validateSellerShippingOption`
  (`shipping-options/helpers.ts:21-28`), `validateSellerShippingProfile`
  (`shipping-profiles/helpers.ts:33-41`), `validateSellerStockLocation`
  (`stock-locations/helpers.ts:17-23`), `validateSellerInventoryItem`
  (`inventory-items/helpers.ts:33-40`), `validateSellerCustomerGroup`
  (`customer-groups/helpers.ts:41-47`), `validateSellerFulfillmentSet`
  (`fulfillment-sets/helpers.ts:33-40`, resolves set → location → `stock_location_seller`).
- **Param-binding middleware:** the whole `/vendor/sellers/:id` subtree. Every write in
  `sellers/middlewares.ts` carries `ensureSellerIdParamMiddleware` (`:107, :125, :143, :161, :179,
  :251`), and both `/:id/members/:member_id` writes additionally carry
  `ensureSellerMemberParamMiddleware` (`:265-266, :280-281`). **No registration is missing** — the
  top-severity "seller A writes B's payment-details" scenario does not exist.
- **Child-of-parent binding on nested action routes:** every `:action_id`, `:item_id`,
  `:fulfillment_id` and `:zone_id` across claims, exchanges, returns and order-edits is re-verified
  against the already-checked parent — the Medusa core-flow validation step queries the order change
  with `filters: { order_id | return_id | claim_id }` before searching its `actions`, and
  `fulfillment-sets/.../[zone_id]/route.ts:55,65,95,105` asserts the zone is in the validated set.
  This is a real check, not a name.
- **Money movement — no findings.** `payments/:id/capture` is an unconditional refusal for every
  seller (`payments/capture-authority.ts:29-34`). `payments/:id/refund` resolves
  payment → payment_collection → cart → `order_cart` → `order_seller` filtered on
  `{seller_id, order_id}` (`payments/refund-authority.ts:143-157`), then **caps the amount to that
  seller's own order total minus ledger refunds and refuses an over-request rather than trimming
  it** (`:159-199, :226-231`). `payouts/:id` exposes no write method at all.
- **Create-only routes** take `seller_id` from `req.seller_context` and accept no target id:
  `offers` POST, `offers/batch` (`.strict()` validator with no `id` field), `campaigns`,
  `customer-groups`, `inventory-items`, `price-lists`, `payout-accounts`, `promotions`,
  `shipping-options`, `shipping-profiles`, `stock-locations`, `sellers`, `uploads`.
- **Correctly-scoped batch routes** (contrast with findings 1, 2, 6, 7):
  `offers/:id/inventory-items/batch` verifies each `delete[]` id is linked to the validated offer
  (`workflows/offer/workflows/batch-offer-inventory-items.ts:155-165`);
  `price-lists/:id/products` derives the deleted price ids server-side filtered by
  `price_list_id` (`price-lists/helpers.ts:97-104`); `offers/:id` bounds nested `prices[].id` with
  `assertOfferPriceOwnership`.
- **GET-only resources — no write surface at all** (so the shared-taxonomy concern is moot; those
  writes exist only on admin routes): `product-attributes`, `product-tags`, `product-types`,
  `product-variants`, `product-categories` (root and `[id]`), `rbac`, `currencies`,
  `feature-flags`, `fulfillment-providers`, `refund-reasons`, `return-reasons`, `regions`,
  `shipping-option-types`, `stores`, `payouts/[id]`, `price-preferences/[id]`.

### 4c. Core observations outside the write-defect class

- `POST /vendor/reservations` validates the body's `inventory_item_id` against the caller but not
  `location_id`, so a seller can reserve their own inventory against another seller's stock
  location. A new row rather than a mutation of B's resource — adjacent to finding 14.
- `products/[id]` GET (`:35-41`) retrieves any product by id with no seller filter, and
  `customer-groups/[id]` GET does not filter its `customers` relation — the read-side half of
  finding 13.

---

## 5. Severity-ranked summary

**Cross-seller data WRITE (14)** — all in `packages/core`, none in uBid's own routes.
Ranked #1-#14 in section 4a. The top tier is #1 (unscoped inventory batch, no check whatsoever),
#2 (inventory level deletion), and #3 (immediate hard-delete of another seller's draft product,
bypassing the approval queue).

**Cross-seller data READ / leak (2)** — finding #13's read-back path
(`GET /vendor/customer-groups/:id?fields=customers.email`) and `products/[id]` GET retrieving any
product unscoped. Both noted in 4c.

**Missing audit trail (1)** — the `ubid_vs_seller_source_ref_ck` constraint that ties `source_ref`
to the owning seller exists only in the unapplied migration (section 6), so a measurement's
recorded author is currently unconstrained in the deployed database.

## 6. Operational finding — the known fix's migration is NOT applied

Verified by SELECT against the live database (`DATABASE_URL` from `.env`, read-only):

```
SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
 WHERE conrelid='ubid_variant_shipping'::regclass AND contype IN ('p','u');
--  ubid_variant_shipping_pkey | PRIMARY KEY (variant_id)
```

The live `ubid_variant_shipping` table **still has `PRIMARY KEY (variant_id)` and has no
`seller_id` column at all** (confirmed against `information_schema.columns`; every other
scope-critical `ubid_*` table does have one). `ops/migrations/2026-12-25-ubid-variant-shipping-seller-scope.sql`
— which adds `seller_id`, re-keys the PK to `(seller_id, variant_id)`, and adds the
`source <> 'SELLER' OR source_ref = seller_id` audit-trail constraint — has not been run here.

Two consequences:

1. **The route is currently broken in this environment, not merely unprotected.**
   `upsertVariantShipping` inserts a `seller_id` column and uses `ON CONFLICT (seller_id,
   variant_id)` (`apps/api/src/lib/ubid-shipping/repo.ts:191-214`); `shippabilitySummary` filters
   `WHERE seller_id = :s`. Both fail against the deployed schema, so `POST` and `GET
   /vendor/shipping/variants` error outright.
2. **The structural guarantee the fix relies on does not exist where it matters.** The fix's own
   comment says the check is "a SQL scope … so a future route cannot reintroduce the hole by
   forgetting it" — but in the deployed database the only barrier is the route-level
   `variantsOfferedBySeller` call. The composite primary key and the `source_ref` audit constraint
   are absent.

Corroborated while verifying (read-only): 250 live variants, **193 offered by more than one seller,
maximum 5** — exactly as the defect report states. The table currently holds 0 rows, so the
migration's "safe to re-key" precondition still holds and it can be applied as written.

**Recommendation:** apply the migration before relying on either the route or its grain guarantee.
