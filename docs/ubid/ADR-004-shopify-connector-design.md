# ADR-004 — Shopify connector (Phase 2A)

**Status:** direction APPROVED by the owner with rulings 1–9 applied. Implementation
contract below, awaiting final go. Nothing implemented.
**Precondition:** MET — the category-drop defect is fixed and refrozen at `6d6167ca`.
**Verified against Shopify's live documentation on 2026-09-02** (see "Verified facts").

## Principle

The connector is an **ingestion adapter, not a second importer**. Shopify becomes
one more producer feeding the pipeline already proven for CSV:

```
Shopify → normalise → category map → canonical matcher → review → SellerOffer → inventory
```

Shopee, WooCommerce and AI Store Scan then feed the same machinery.

## Verified facts (checked, not assumed)

| Fact | Consequence for uBid |
|---|---|
| Latest stable API version is **2026-07**; quarterly releases, each supported ≥12 months | Pin `2026-07`. A version bump is a reviewed change. |
| REST Admin API is **legacy** (2024-10-01). New public apps must be built **exclusively on GraphQL** (2025-04-01). REST product/variant resources and the pre-2024 GraphQL product APIs are deprecated in favour of the new product model | **GraphQL only. No REST anywhere in this connector.** This corrects the first draft, which mentioned REST paging. |
| The new product model supports up to **2048 variants per product** | Grouping must not assume the old 100-variant ceiling. |
| Token exchange and managed installation are for apps **embedded in the Shopify admin**; standalone/API-only apps use the **authorization code grant** | uBid's connector is driven from the uBid Seller Center, so it is standalone: **authorization code grant**. |
| Bulk reads run via `bulkOperationRunQuery`, returning **JSONL** at a URL; completion via the `bulk_operations/finish` webhook or polling. From **2026-01, up to five concurrent bulk queries per shop per app** | Initial import is a bulk query, and several shops can be backfilled in parallel. |
| App Store apps must subscribe to the compliance webhooks (`customers/data_request`, `customers/redact`, `shop/redact`); an invalid HMAC must return **401**; a valid one must be acknowledged **200** and acted on within **30 days**. `shop/redact` arrives **48 hours after uninstall** | Compliance endpoints are part of V1, not a later chore. See the note under ruling 7. |

## Owner rulings, applied

1. **The variant is the synchronisation unit.** `Product.id` is the grouping identity, `ProductVariant.id` the external item identity → uBid ImportItem → variant / SellerOffer.
2. **A durable source link exists** (below). The per-job `ImportItem.offer_id` is not sufficient for ongoing sync.
3. **Credential references only.** `credentials_ref` points at a secret store. A Shopify token never appears in import tables, job payloads, logs or anything the browser can read.
4. **Minimum scopes:** `read_products`, `read_inventory`, `read_locations`. Nothing else without a later approved feature that genuinely needs it.
5. **V1 is one-way, Shopify → uBid.** No writes back.
6. **Source of truth with explicit overrides.** Shopify owns imported product content, source price and source stock; uBid owns canonical category, canonical matching, publication/moderation state and marketplace-specific metadata. A seller's uBid-side edit is stored as an explicit pin, never erased by the next sync, and is releasable with "use the Shopify value again".
7. **Source deletion never deletes canonical data.** A deleted or archived Shopify variant deactivates that seller's offer as policy allows; the canonical product and every other seller's offer survive. Uninstall stops sync and disposes of the credential without destroying uBid catalogue history.
8. **No invented foreign exchange.** A non-PHP source price is staged and flagged *Price required in PHP*; the seller must supply a PHP price before publication.
9. **One public app**, not a custom app per merchant. Connect → authorise → return → analyse → review → import.

### A wrinkle ruling 7 does not cover

`shop/redact` obliges uBid to erase *the store's* data within 30 days of uninstall.
That is compatible with keeping uBid catalogue history, but only if the two are
separated: on redaction uBid purges the **Shopify-side** material — raw payloads,
external ids, the credential, the source row — while keeping uBid-native records
(canonical products, offers, orders, the category mappings the seller confirmed).
The source link keeps external identifiers, so redaction empties those columns
rather than deleting the link. Flagged for the owner because it constrains what
the connector may store.

## Durable source link

```
ubid_source_link(
  id, source_id, seller_id,
  external_product_id, external_variant_id,
  canonical_product_id, variant_id, seller_offer_id,
  last_source_hash, last_synced_at, sync_status,
  overrides jsonb,        -- fields pinned by a seller's uBid-side edit (ruling 6)
  created_at, updated_at
)
UNIQUE (source_id, external_variant_id)
INDEX  (seller_offer_id), (source_id, sync_status)
```

`sync_status`: `linked` · `pending_review` · `conflict` · `source_deleted` · `unlinked`.
`overrides` records which fields the seller pinned, the pinned value and when — that
is what makes "use the Shopify value again" a real, reversible action.

## State machines

**Source:** `CONNECTED → INITIAL_IMPORT → ACTIVE`, with `SYNC_ERROR`,
`REAUTH_REQUIRED` and `DISCONNECTED` reachable from any live state.
`REAUTH_REQUIRED` is distinct from `SYNC_ERROR` on purpose: one needs the seller,
the other needs us.

**Import job:** `queued → fetching → normalizing → matching → awaiting_review →
committing → completed`, plus `partial_failure` and `failed`. The existing CSV job
statuses map onto this; the connector adds `queued` and `fetching`.

## Webhooks and reconciliation

**A webhook is a hint that state changed, never proof that uBid is synchronised.**
Every webhook enqueues a targeted re-fetch of the affected variants through
GraphQL and re-runs normalise → category → match → link. The payload is never
trusted as the new truth: deliveries are at-least-once and arrive out of order.

- Subscribed: `products/create`, `products/update`, `products/delete`,
  `inventory_levels/update`, `bulk_operations/finish`, `app/uninstalled`, plus the
  three compliance topics.
- Dedupe on `X-Shopify-Webhook-Id`; drop any event older than the link's
  `last_synced_at`.
- **Scheduled reconciliation** is what makes the system honest: a nightly
  incremental bulk query by `updatedAt`, and a weekly full bulk query whose set
  difference against the source links detects deletions and missed webhooks.
  Anything present in uBid but absent from the source becomes `source_deleted` and
  follows ruling 7.
- Every operation is idempotent: run token per sync, `unique (source_id,
  external_variant_id)`, `last_source_hash` change detection, and the existing
  one-offer-per-`(seller, sku)` rule.

## Implementation contract

In order, each independently testable:

1. Secret store + `credentials_ref` resolution (no token in ordinary tables).
2. OAuth: authorization code grant, `state` HMAC single-use with a short TTL,
   shop-domain validation, scope verification on callback.
3. `ubid_source_link` + `unique (source_id, external_id)` on import items.
4. GraphQL bulk read → JSONL → normalise → ImportItem, one per variant.
5. Category mapping for Shopify inputs (`product_type`, then collections, then
   tags) on top of the mapper shipped in `6d6167ca`.
6. Review, commit and inventory: unchanged engine.
7. Non-PHP staging and the PHP price prompt (ruling 8).
8. Webhooks with HMAC verification, id dedupe and watermarking; compliance topics.
9. Scheduled reconciliation, nightly incremental and weekly full.
10. Overrides and "use the Shopify value again" (ruling 6).
11. Uninstall and redaction handling (ruling 7 plus the wrinkle above).

**Out of scope:** writes back to Shopify, orders, customers, fulfilment, Shopee,
WooCommerce, AI Store Scan, and any change to the matcher's scoring, the commit
money path or the department tree.
