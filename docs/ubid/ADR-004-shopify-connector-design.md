# ADR-004 — Shopify connector (Phase 2A)

**Status:** PROPOSED — designed, audited, awaiting owner approval. Nothing implemented.
**Audited at:** `0266c8bf`. Import engine frozen at ADR-002; taxonomy frozen at ADR-003.
**Full design:** https://claude.ai/code/artifact/a3542a4a-8d76-4531-8243-e054cc9264ba

## Principle

The connector is an **ingestion adapter, not a second importer**. It produces the
same `ubid_import_item` rows the CSV importer produces and hands them to the same
engine. Validation, matching, seller review and commit are unchanged.

## Audit findings

The frozen schema was built for this: `ubid_import_source.kind` already accepts
`'shopify'`, `credentials_ref` is already a pointer rather than a secret, and
`ubid_import_item` already carries `external_id`, `content_hash`, `raw` and
`normalised`.

**Defect found, pre-existing and not Shopify's fault:** `csv.ts:79` fills
`normalised.category` and nothing ever reads it. The matcher ignores it and the
commit path attaches no category to the product it creates, so **every product
imported so far has landed outside the taxonomy** — including the Golden Slice
run. Reported, not fixed: the importer is frozen and this is not a regression or
a security defect. It must be fixed as part of this phase, because without it a
large imported catalogue is unbrowsable no matter how good ADR-003's tree is.

Other gaps, all additive:

| Gap | Consequence |
|---|---|
| No durable external link | `item.offer_id` is per-job. Ongoing sync needs `(source, external variant) → product/variant/offer + last hash`, or the second sync cannot tell changed from new. |
| `idx_ubid_import_item_ext` is not unique | A connector needs `unique (source_id, external_id)`. |
| No credential store | `credentials_ref` points nowhere. A token must never sit in `config`, which the review UI reads. |
| No category map table | Needed so a merchant's second import resolves categories the way their first did. |
| `kind` check lacks `'shopee'` | A reviewed constraint change when that connector lands. |

## Design summary

- **Unit of import is the Shopify variant.** `ProductVariant.id` is `external_id`;
  `Product.id` groups rows into one canonical product with many variants.
- **Category mapper** (`(source_kind, external_key) → ubid_category_id`, global
  defaults plus per-seller overrides) reads `product_type`, then collections,
  then tags. It never creates a category; an unmappable value resolves to the
  nearest confident department and is flagged for the seller, whose confirmation
  is written back to the map.
- **Scopes:** `read_products`, `read_inventory`, `read_locations`. No
  `read_orders`, no `read_customers`, no `write_*` — uBid does not push to
  Shopify in V1 and should not hold the ability to.
- **Idempotency in four layers:** run token per sync, `unique (source_id,
  external_id)`, `content_hash` change detection, and the existing one-offer-per-
  `(seller, sku)` rule. Webhooks additionally dedupe on `X-Shopify-Webhook-Id`
  and drop events older than the stored `last_synced_at`.
- **Field ownership:** Shopify owns title/media/barcode/options, and by default
  price and stock; uBid owns category and publication state. A uBid-side edit
  pins that field until the seller resolves the conflict — a seller's edit is
  never silently overwritten.
- **A delete is never a delete.** Deleted, archived or unpublished in Shopify
  unpublishes the uBid offer at most; the canonical product and order history
  survive, because other sellers may be on that same product.
- **Uninstall stops sync, removes nothing.**
- **Scale:** bulk operation for the first sync, `updated_at` + cursor for
  incremental, pinned API version.

## Rulings requested

1. Shop not trading in PHP — recommended: refuse the price, seller sets it in review.
2. Shopify deletion — recommended: propose the unpublish, opt-in to automatic.
3. Price ownership default — recommended: Shopify owns, a uBid edit pins.
4. Cadence — recommended: webhooks for freshness, nightly reconcile for truth.
5. Re-approval on update — recommended: no for content, yes if it creates a new canonical product.
6. Public app vs per-seller custom app — recommended: one public app.
