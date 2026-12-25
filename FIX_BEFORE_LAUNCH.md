# FIX BEFORE LAUNCH

Blocks nothing. One line each. Add as found; delete when fixed.

## Money / trust
- Invented FX: 1,112 PHP prices are exactly 56.0000x their USD source; must come from seller-set prices or a recorded FX rate with source and date.
- A seller who edits a cloned 56x price and then runs a deal produces a "substantiated" discount off invented FX — the BASELINE guard does not catch a change away from a baseline.
- Tax: 7 tax regions, 0 rates — no PH VAT charged on any order.
- Production commission rate is unruled; uBid earns 0% until it is set.

## Security
- 14 upstream `packages/core` vendor routes let one seller write another seller's data (see docs/ubid/F-39-VENDOR-ROUTE-AUTHORIZATION-AUDIT.md); worst is `POST /vendor/inventory-items/location-levels/batch` with no ownership check at all.
- `DELETE /vendor/products/:id` auto-confirms on a draft and hard-deletes another seller's product, bypassing review.
- `POST /vendor/customer-groups/:id/customers` turns a cross-seller write into a PII read-back.
- `sellerIdFrom` falls back to the raw `x-seller-id` header; dead in production today, live if a route is ever exempted from the vendor middleware.
- `ubid_variant_shipping` CHECK accepts NULL source_ref on SELLER rows, and seller_id NOT NULL still accepts ''.

## Shipping
- F-31: `bookShipment` has no production caller; the Medusa provider's createFulfillment claims to delegate to it and does not.
- F-31: nothing in production can set `serviceability = 'SERVICEABLE'`, so no seller could ever pass the origin gate even once it is wired.
- F-30: 0 of 250 live variants have weight or dimensions (they are NULL, not 0), so no honest carrier rate call is possible.
- F-30: all 50 live products carry unsourced seed weights a backfill must not overwrite or trust.
- F-33: every carrier interaction to date is the deterministic mock; no real shipment, delivery or return has ever existed.
- Storefront promises "quantity runs out" on deals; `price_list` has no quantity dimension.

## Buyer-facing breakage
- ~~F-27: add-to-cart and region-switch return 500 on an offer unpriced in the cart currency~~ — fixed (`8481a6a7`); the running API still serves the pre-fix build until it is restarted.
- One live offer (`offer_01M1GV515BKA6RT0C6B1BTXMY3`) is priced eur+usd with no php, so it is unbuyable in the PH region; 98 more offer_id rules missing EUR belong to deleted offers.
- Five storefront surfaces advertise mechanisms that do not exist (`/wanted`, `/price-drops`, `/live`, `/flash-deals`, `/make-an-offer`).
- ~~Buyers receive nothing after ordering~~ — order confirmation built (`bef2259a`); still needs SENDGRID credentials and a sender domain before anything actually leaves the box.
- The `notification` table has no `content` column, so what was sent is never persisted — there is no delivery audit trail to reconstruct.
- Notification retry only fires on a prior `failure`; a row left `pending` by a crash between commit and update is treated as sent and never retried.
- An escalated price proposal is invisible to both sides — the buyer is told "no deal" and `packages/vendor` has no proposal UI at all.

## Catalogue
- F-32: all sellers are EUR with European warehouses; the PH storefront has no Philippine supply behind it.
- 12 of 13 departments contain zero live products.
- The product matcher has never run (import tables empty) and 0 variants carry a GTIN, so its decisive tier matches nothing.
- Accepting an AMBIGUOUS import row with no variant chosen silently attaches it to the machine's top guess.

## Build / ops
- `packages/vendor/dist/extension-targets.js` and `packages/core/dist` are absent; the Seller Center cannot be rebuilt from this tree.
- `@mercurjs/admin` build dies with ERR_WORKER_OUT_OF_MEMORY on this host.
- No uBid git remote on this machine; source survives only as the local bundle until it is copied off.
- C-14's merchandising read layer is built and reachable from nothing — no route, no component, no scheduled sweeper.
- Consent has no artefact anywhere (no column, no UI, no suppression list) and 0 phone numbers exist, so SMS/Viber has no addressee.
