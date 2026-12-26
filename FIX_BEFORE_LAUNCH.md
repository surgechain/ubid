# FIX BEFORE LAUNCH

Blocks nothing. One line each. Add as found; delete when fixed.

## Money / trust
- Invented FX: 1,112 PHP prices are exactly 56.0000x their USD source; must come from seller-set prices or a recorded FX rate with source and date.
- A seller who edits a cloned 56x price and then runs a deal produces a "substantiated" discount off invented FX — the BASELINE guard does not catch a change away from a baseline.
- Tax: 7 tax regions, 0 rates — no PH VAT charged on any order. Mechanism built (`8a9072bd`); the rate, inclusive-vs-exclusive, TIN, registration status, statutory taxpayer and exempt treatment are all still unruled.
- 🛑 Turning on ANY nonzero VAT rate breaks the ledger: upstream never rounds subtotal/tax_total to the centavo, so `toMinor` raises MoneyPrecisionError on most orders (PHP 99.99 @ 12% = 11.9988). Must be fixed before a rate is set.
- Tax-inclusive pricing silently shrinks the commission base by 1/(1+rate), because `item.subtotal` is NET for inclusive lines.
- An unconfigured tax region and a genuinely zero-rated one are indistinguishable — both yield empty tax lines.
- Production commission rate is unruled; uBid earns 0% until it is set.

## Security
- ~~14 upstream vendor routes let one seller write another seller's data~~ — all 14 closed (`6436894d`, `8f224fea`); integration specs for 11 of them are written but NOT yet run.
- `ensureSellerOwnsProduct` passes on any `product_seller` row, which is the *sell allowlist*, not authorship — so an allowlisted seller could delete a product they did not author. Not exploitable today (`product_seller` has 0 rows).
- `update[].id` passthrough on the inventory batch route is currently stopped only by a DB unique index, not by the authorization check.
- A member may belong to two sellers; confirm the product-ownership fix cannot let one seller reach the other's products through a shared member.
- `sellerIdFrom` falls back to the raw `x-seller-id` header; dead in production today, live if a route is ever exempted from the vendor middleware.
- `ubid_variant_shipping` CHECK accepts NULL source_ref on SELLER rows, and seller_id NOT NULL still accepts ''.

## Shipping
- ~~F-31: `bookShipment` has no production caller~~ — the provider now delegates (`aefef66d`).
- ~~F-31: nothing can set `serviceability = 'SERVICEABLE'`~~ — a verification path exists, but it requires a connected carrier and so **verifies nothing until J&T credentials arrive**. No seller can be marked serviceable today.
- `bookShipment` gates the origin but never calls `validateDestination` — a booking can reach a carrier with an unvalidated destination.
- Medusa's address cannot carry a PH barangay or region at all (three levels vs four); both are read from address metadata, which is not a validated source of truth.
- `validateDestination` requires a region while `Destination.region` is typed optional — any destination without one fails despite the type.
- F-30: 0 of 250 live variants have weight or dimensions, so no honest carrier rate call is possible. A gate now REFUSES rather than guessing (`9c41ec65`), which means carrier shipping is unavailable until real measurements exist — the catalogue data is the remaining work.
- F-30: the unsourced seed weights are on `product`, NOT `product_variant` (all 307 of those are NULL). A backfill aimed at product_variant finds nothing; one aimed at product would fan 50 product-level weights across 250 variants.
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

## Found by review (2026-12-25)
- A seller can raise a base price, publish a flash deal at the old price, and have the public surface advertise a discount that never existed: `substantiateDiscount` takes the 30-day maximum with NO duration requirement. Gating the strikethrough on PROMOTION (`e5d1f1ee`) narrowed this but did not close it — a deal is now exactly the case that may carry a "was".
- Discount percentages drift DOWN by one in ~400 probed cases (`Math.floor(((was-now)/was)*100)` should be `Math.floor(((was-now)*100)/was)`). It never overstates, so it is honest-but-wrong.
- `price.rules_count` must equal the live rule count or Medusa's cart silently never matches the price; C-14's reader does not check it, so a wrong value is visible to uBid and invisible to checkout.
- `GET /store/ubid/prices` truncates at 50 offers with no signal, and a live product already has 48.
- The merchandising sweeper and its detector are not atomic: with more than one cron worker, worker B reports a false defect for what A just demoted.
- 98 soft-deleted offers still carry live price rows.
- Every integration spec written by an agent but not yet run is coverage we do not have: 11 authorization routes, flash-deals vendor, and ph-booking-via-provider.

## Found by review wave 2 (2026-12-25)

### Flash deals / honest pricing — the fabricated "was" is NOT closed
- ~~A seller can raise base price then deal at the old price to advertise a fake discount~~ — closed (`519a15fd`): the reference is now the LOWEST prior price, so a spike can never be the reference.
- ⚠️ **Still open — the introductory-price shape**: list at 9000, never drop, immediately discount to 1000, and the reference is legitimately 9000 because that is the base price a non-deal buyer pays. Needs a real duration requirement, or anchoring the window to `starts_at`.
- ~~A deal 1 centavo under base yields a 0% strikethrough~~ — refused (`519a15fd`).
- Every C-9 refusal is bypassable through the GENERIC price-list API: the deal is just a seller-linked `price_list`, and `POST /vendor/price-lists/:id` can set `ends_at: null`, a retroactive `starts_at`, resurrect an ended deal, or flip `type` to `override` so the cart charges ABOVE base while the reader still shows BASE. `prices/batch` with `rules:{}` drops the `offer_id` rule and prices every seller's offer on a shared variant.
- Windows accept 1970 starts and +10y ends; edits move `starts_at` arbitrarily backwards.
- Naive timestamps parse as server-local UTC; Philippine wall-clock is 8 hours off.

### Tax — the refusals govern nothing
- `apps/api/src/lib/ubid-tax/` has ZERO importers outside itself. Both upstream silent-zero paths are still live on every PH checkout, and `ubid_tax_policy.state` has no effect on `tax_rate`: an admin creating a rate charges VAT while the policy reads UNRULED, and SUSPENDED does not disable anything. The mechanism exists; nothing calls it.
- `ACTIVE` only checks the rate id is NOT NULL — it accepts a nonexistent or soft-deleted rate, which is the exact silent zero it claims to end.
- The precision break is wider than VAT: it fires first on the unrounded payment amount in `allocation.ts`, and percentage commission is equally unrounded — hidden only because all live commission amounts are 0. Fix at the loader boundary before EITHER VAT or percentage commission goes live.
- A missing `tp_system` provider would insert a NULL provider_id and throw on every PH cart.

### Shipping
- `cancelFulfillment` does not call `cancelShipment`: Medusa's compensation leaves the row BOOKED and the idempotency key occupied, so a retry returns the cancelled waybill.
- `bookingKeyFor` ignores the fulfillment, so partial fulfillments of one order all share the first parcel's waybill.
- Nothing populates booking context on the real checkout path, so `POST /vendor/orders/:id/fulfillments` currently always throws FulfillmentContextMissing — the delegation only works for hand-built data.
- `ph-booking-via-provider.spec.ts` resolves the wrong provider ids (`fp_mock-ph_mock-ph` vs the real `fp_ubid-carrier_mock-ph`), so it cannot start.
- Verification has a TOCTOU: a concurrent address edit can be stamped SERVICEABLE for an address the carrier never saw.

## Found by review wave 3 (2026-12-25)
- 🛑 `ops/migrations/2026-12-25-ubid-variant-shipping-seller-scope.sql` had never been applied, so `ubid_variant_shipping` had no `seller_id` column while committed code queried it — every seller-scoped shipping read would have 500'd. APPLIED to dev 2026-12-25. **There is no boot check that code and schema agree; add one.**
- `quoteShipment` turns the measurement gate's refusal into a fallback PRICE: `UnmeasuredParcel` is not rethrown before the fallback branch, so an unmeasured box gets quoted.
- The F-30 attestation is forgeable in-process — `attestationOf` walks the prototype chain, and `attestParcel` is exported.
- Production parcels reach `calculatePrice` as JSON, so the attestation Symbol never survives: carrier-rated `calculatePrice` cannot price even a correctly measured variant. Needs the parcel rebuilt from the database rather than trusted from caller context.
- `quoteForSellerShipment` and `assertOptionSellable` have zero non-test callers.
- A parcel attested with `seller_id: null` skips the owner check in `book()` and the mix check in `combineParcels`.
- `quote.ts` quantity handling: `NaN` silently drops a line item (under-pricing it); `Infinity` loops unbounded.
- `ph-booking-via-provider.spec.ts` still encodes the pre-`fe522a6e` contract (seller/order on `data`) and cannot start — wrong provider ids too.

## D-1 Wanted review (2026-12-25)
- 🛑 **Spam and harassment have no remedy.** No post cap, no rate limit, no takedown route, and `REMOVED` is explicitly refused as a state. The one-active-response constraint bounds only ACTIVE, so a seller can respond → buyer DECLINEs → respond again, unbounded. One flooder pushes real posts off the board and phishing text reaches every seller. Today the only fix is psql.
- Closing a post does not freeze it: a seller can edit their price on a FULFILLED post and a buyer can ACCEPT on a CLOSED one.
- No upper bound on budget or quantity: `1e300` becomes a 500, and `9007199254740993` is silently stored as `...992` — a figure nobody typed. `true` coerces to quantity 1.
- Hiding `customer_id` is cosmetic against off-platform contact: `message` and `description` carry phone numbers and URLs freely in both directions.
- `close` silently maps any unrecognised `outcome` to CLOSED, undercounting the success metric.
- `pending_approval` sellers can read every want and every budget.
- 🔑 **The privacy claim was untested.** The 31 assertions probe ownership, not privacy — the only privacy check is a column-name blacklist, and because the view whitelists columns, widening it to `p.*` still passes 31/31.

## Systemic (2026-12-25)
- 🛑 **Nothing reconciles hand-run `ops/migrations/` SQL against the live schema.** Two migrations were committed-and-depended-upon but never applied in a single session (shipping seller-scope; Wanted). Unit specs cannot catch it: they build their own scratch database and apply the migrations themselves, so they test the schema the code expects, never the one that exists. Both now applied; a guard is being built. `2026-12-25-ubid-ph-vat.sql` remains deliberately withheld.

## Tax governance review (2026-12-25) — DO NOT APPLY THE TAX MIGRATIONS YET
- 🛑 **Applying `2026-12-25-ubid-ph-vat.sql` + `-tax-governance.sql` would take the PH storefront down at cart creation.** A live Philippines region exists, cart creation auto-fills `country_code` and runs `updateTaxLinesWorkflow`; the hook throws `TaxPolicyUnruled`, which is NOT a `MedusaError`, so the buyer gets `500 "An unknown error occurred."` The whole country is down until a policy is ACTIVE. Fix before applying: make the refusal a `MedusaError` (NOT_ALLOWED → 400 with a legible message).
- 🛑 **A third tax-line writer is unguarded**: `updateOrderTaxLinesWorkflow` has its own `setTaxLineContext` and nothing registers on it. A seller adding an item to a PH order invoices ₱0.00 VAT silently. The existing handler destructures `{cart}`, so reusing it there would fail OPEN.
- The DDL "no drifted rate" claim is false in three ways: `UPDATE tax_rate SET is_default=false`, moving the rate to another region, and `UPDATE tax_region SET metadata='{}'` — which un-manages the region and neuters the trigger entirely.
- No test imports the tax hook file: deleting its two registration lines, or changing `{cart}` to `{order}`, still passes 66/66.
- Representability is surveyed on `unit_price x quantity`, but upstream taxes `subtotal - discount_subtotal` and uses `item.is_tax_inclusive`. Every percentage promo on a non-round price passes the survey and then throws in `allocation.ts` AFTER payment.

## Engagement / gamification (2026-12-25)
- Philippine consumer and promotion rules for prize wheels and contest-style rewards have NOT been researched. Required before any wheel is shown to a real buyer.
- Owner decisions still open, not blocking the build: coupon budget per month, reward sizes, and whether referral pays store credit or coupons.

## Engagement Phase 1 (2026-12-25) — open items
- The scarcity route, deals routes and cart nudges are type-checked by swc's transform only; no `tsc` project check and no HTTP integration spec has been run against any of them.
- No storefront UI exists for any Phase 1 surface. Every badge, countdown and nudge is server-side only — nothing is visible to a buyer yet, and a storefront build is required to change that (and a build wipes the standalone bundle, so `ops/storefront-deploy.sh` must run after it).
- `GET /store/ubid/deals/ending-soon` requires `currency_code` and 400s without it: a shelf that quotes a price may not guess the currency. Confirm that is what the storefront will send.
- The deals shelf puts every candidate to `effectivePriceFor` and keeps only those it calls PROMOTION for that same price list — so a shelf entry costs one price resolution per candidate. Watch this if the window ever widens.
- Phase 2 is foundation only: the wheel and streak exist, but coupon issuance through Medusa promotions, the wallet, and the device/IP fraud caps are still being built.
- Phase 3 (missions, referral, alerts, trending) is in flight and unverified.

## Review wave 3 (2026-12-25) — engagement, supply, wanted

### Fixed in this session
- ~~Social proof was permanently zero~~ — `soldSince` joined non-existent columns and its catch returned 0 (`4e1647bd`). Failed reads now return null; cancelled orders excluded; cart counts bounded to 48h; minimums floored at 1.
- ~~The PH fixture script shipped a committed password for 8 APPROVED vendor logins with no env guard~~ — now a per-run random credential behind `UBID_ALLOW_FIXTURES=true` and a non-production check.

### Open, highest first
- 🛑 **The raise-then-drop spike still works on the live data shape.** All 3,454 history rows are BASELINE, so there is no legitimately lower observed price to be the reference, and the spike becomes it: base 1000 → 9999 → promo 950 advertises "was ₱9999, −90%". Needs a dwell requirement in `referencePriceFor`, not just the lowest-price rule.
- ~~Rewards overdraw~~ — **closed and proven under concurrency.** Five racers released from a barrier spend 400 against a balance funding two: exactly 2 granted with the lock, 4 granted without it. A naive check-then-insert runs through the same barrier as a control and is asserted to over-grant, so the race is demonstrably real.
- 🛑 **Wanted's abuse caps are racy** under READ COMMITTED — both the subquery and the trigger count a snapshot excluding the concurrent uncommitted row, so K parallel requests overshoot by K−1. The response cap is protected only by accident, via a unique index. Needs `pg_advisory_xact_lock` in the trigger.
- The Wanted moderation migration is unapplied, so there is no hourly cap live and `removePostByOperator` would fail.
- Spin/check-in write their row and their grant non-atomically: a crash between them consumes the period and pays nothing, and the replay path reports a credit from the prize table rather than the ledger.
- The odds trigger checks only the NEW wheel on an UPDATE of `wheel_key`, so moving weight between wheels in one transaction can leave the source wheel broken. `oddsFor` publishes without asserting the total.
- PH fixture: all 58 inventory items link to ONE seller, because `createOffersWorkflow` is called once for 8 sellers and upstream links every item to `offers[0].seller_id`.
- PH fixture: a partial apply is unrecoverable — ~80 workflow calls, no transaction, registry written last, and a rerun exits "nothing to do".
- PH fixture weights are `source='ADMIN'`, which the quote gate trusts as measured; they are plausible-looking constants, not measurements. Needs a weaker `FIXTURE` source the gate refuses.
- `stockForOffer` ignores `required_quantity` and `allow_backorder`, so a bundle can read "only 4 left" when 2 are sellable.
- Suspending the EU seed sellers may be a storefront no-op: store offer selection has no seller-status filter.
- `price_increased` corroboration proves only that some price row once held that amount, not that it was in force when the line was created.

## Unresolved test failures at the end of the 2026-12-25 build window
- Referral: a later non-first order marks the referral REFUSED when it should stay LINKED, so the buyer's genuine first order can no longer qualify. The test is right; the code is wrong.
- Tax: "leaves an ungoverned jurisdiction's order alone" fails on the new order-workflow reader.
- Coupons/fraud (3): two refusal tests fail because an explicitly-passed `undefined` falls through to a default parameter that reads an env var another test set — guard may be right and test wrong, undetermined. The third, that issuing writes the promotion plus its application method, rule and campaign, is undiagnosed.
- `ops/schema-guard` now expects the coupons tables; the migration is applied but not recorded in `ubid_migration`, and 15 earlier files remain applied-but-unrecorded.

## Raw-IP test (2026-12-25, before any storefront build)
- `http://155.117.40.122/` → 301 to https; `https://155.117.40.122/` → 307 to `https://155.117.40.122/ph`. The host is PRESERVED — no leak back to `localhost:3000` — so the locale-middleware fix holds on the IP path too.
- The certificate is `CN = ubid.surgechain.io` only, so a browser on the bare IP gets a name-mismatch warning before reaching the page. Inherent to IP access, not a defect: buyers must use the domain. If raw-IP access is ever wanted for real, it needs its own certificate or a SAN.

## Storefront build — DONE (2026-12-25, build lsUrTrXQCYreY24y_futX)
- Rebuilt at load 1.64, deployed with `ops/storefront-deploy.sh`, verified, restarted. Domain and raw IP both serve; CSS 62,259 bytes, JS and the header logo 200; `/ph`, `/ph/best-deals`, `/ph/categories`, `/health` all answer.
- 🔑 The guard proved itself on the real thing: immediately after `next build`, `ops/storefront-verify.sh` exited 1 with ".next/static missing — a build ran after the deploy; re-run ops/storefront-deploy.sh". That is the exact state that silently cost the styling this morning, now refused automatically.
- ⚠️ STILL TRUE: the engagement surfaces remain invisible to buyers. The rebuild shipped the existing storefront, not new UI — every Phase 0-5 surface is a server route with no component calling it. Buyer-visible gamification needs storefront components, which nobody has written.

## Phases 6-8 in flight (2026-12-25)
- 🚨 **`recordEvent` had NO production caller and `ubid_engagement_event` had 0 rows.** Trending ranked on views/adds that were never recorded, and the missions browse/cart/wishlist tasks could never complete. Built in Phase 0 and never wired — the FOURTH "built and reachable from nothing" defect today after F-26, F-31 and C-14. Being wired now: ADD_TO_CART server-side via a workflow hook, PRODUCT_VIEW as a rate-limited client-reported route.
- ⚠️ A client-reported PRODUCT_VIEW is farmable. Missions cap per period and per day and count DISTINCT refs; whether that is sufficient is an open judgement, recorded rather than assumed.
- Phase 6 storefront UI is being written as NEW components only; the supervisor owns the build, the deploy script, and placing components into existing pages. The styling was lost and restored once today — no agent may touch existing pages or `next.config.ts`.
- Phase 7 is running on the FX provenance gate, the PH VAT activation path (a single transaction so there is no window where carts fail), the `sellerIdFrom` header fallback, and the remaining F-31 items (`validateDestination` never called from `bookShipment`; the `region` typing contradiction; address metadata is not a validated source; the provider spec cannot start).
- Phase 8 is building an end-to-end buyer journey against real HTTP, with a harness asserting the invented schema columns do NOT exist.

## Scorecard on test faults (2026-12-25)
Of the ten test failures resolved today, **six were faults in the TESTS, not the code**: the referral fixture predating its own link, the tax stub ignoring binds, three shipping fixtures missing measurements, two coupon refusals defeated by a defaulted parameter, and two group-buy tiers whose arithmetic contradicted their own comments. Only four were real code bugs. Worth remembering before treating a red test as proof of a broken feature — and equally, four dead features passed green tests, so a green one is not proof either.

## Phase 6 — buyers can now see the engagement work (2026-12-25, build Owx2NgZdhzVwLdmp3ydqZ)
- `/rewards`, `/rewards/spin`, `/rewards/check-in`, `/rewards/missions`, `/rewards/wallet` all serve 200, and the spin page renders its published odds to a buyer: 50 / 30 / 15 / 5 percent, totalling 100, including the "No prize this time" row.
- Original styling intact: CSS 62,984 bytes (grew from 62,259 with the new components), logo 200, every existing route unchanged. The guard refused the post-build state before `storefront-deploy.sh` ran, exactly as designed.
- Raw-IP test passed again: `http://155.117.40.122/` → 301 → `https://155.117.40.122/ph`, host preserved, no localhost leak.
- 🚨 **The API had been running since 2026-12-17 — eight days.** Every API change made today was unreachable until it was restarted just now: F-27's 400, notifications, the F-30 measurement gate, the tax hook, and all the engagement routes. `GET /store/ubid/wheel` returned "Cannot GET" and the page honestly rendered "not available", which is why a 200 from the page proved nothing. **A route being committed is not a route being live** — check the service start time, not just the file.
- The home-page "deals ending soon" shelf renders nothing, correctly: every `price_list` row in this database is soft-deleted, so there is no live deal in the window.
- Scarcity returns all three badges as `null` for the probed offer, correctly: no low stock, no 24h sales, no live carts.

## Phase 8 — buyer journey test is NOT passing (2026-12-25)
- `integration-tests/http/journey/buyer-journey.spec.ts` is written (54 KB) with two new route shims, and stands at **10 of 19 passing**. The first failure is a corroborating row count — `cart_line_item_offer_offer` rows the spec expects after add-to-cart are not there — so the remaining nine cascade from it. Unresolved.
- ⚠️ The agent that wrote it left **four polling wait-loops** running, each `until`-looping on `pgrep -fc jest`. Because every loop's own command line contains the word "jest", they counted each other and could never see the slot as free — a self-inflicted deadlock that kept the host at load ~3.9 and made the agent report "monitor armed" six times without ever delivering a result. Killed, and the agent stopped. **Lesson for future agent briefs: a wait-loop whose predicate matches its own command line never terminates.**
- F-30 data owed: 1,107 (seller, variant) pairs have no complete measurement; `bun run ops/intake/check.ts` reports it. Owner must supply the CSV — board §11.3 has the exact fields.
- F-31 data owed: 5 sellers have offers and no PH origin address. Same check, same section.
- 50 seeded products carry a weight with `source = UNSET` that no source stands behind — an import must neither trust nor silently overwrite it.
- `integration-tests/.env.test` ships a password-less `DATABASE_URL`; any suite preferring it over `DB_PASSWORD` dies in SASL. Fixed in ubid-fx; other suites may have the same latent bug.
- J&T credentials still gate `SERVICEABLE` — supplying measurements and addresses makes the gate passable, not passed.
- Storefront banner "SIMULATED DEMO: not real stock or prices" is host-gated to `UBID_SIMULATED_BANNER_HOSTS` (default `155.117.40.122`); it does NOT show on ubid.surgechain.io, which still serves 130 demo products with only a per-product label. Remove the demo data or widen the gate before the domain is shown to anyone.
- `bunx next build` in apps/storefront stalled indefinitely at startup (no CPU, no output past "Environments: .env") until re-run with `NEXT_TELEMETRY_DISABLED=1`. A stall leaves `.next/standalone` already wiped, so the live service survives only on open file handles and would fail to boot if restarted mid-build.
- The wheel's store route and the storefront were written against two different contracts: `GET /store/ubid/wheel` returned `already_spun`/`prize`, the component reads `can_spin`/`spin`. Both sides had passing tests; the Spin button therefore never rendered for anybody, signed in or not. Fixed, with route-level contract tests — but check every other ubid store route against the type the storefront reads, because nothing structurally prevents the same split (checkin, missions, wallet, alerts, calendar, group-buy).
- `MarketplaceNav`'s "Free spin" entry is static and does not read the `welcome_wheel` flag. With the flag off the link still shows and the destination says the wheel is not available — honest, but a dead nav entry.
- Storefront builds now go through `ops/storefront-build.sh` (telemetry disabled, bundle backed up first, auto-restore on failure) and `ops/storefront-rollback.sh`. Both restore paths are proven against a build that destroys the bundle then fails. Using `bunx next build` directly is still possible and still unsafe — nothing enforces the wrapper.
- The wheel's spin INSERT and its ledger grant are still **not one transaction**. `SqlRunner` exposes only `raw`, so `BEGIN` would seize an arbitrary pooled connection, and a data-modifying CTE would be a second write path into the ledger bypassing `grant()`'s validation. Needs either `transaction` on `SqlRunner` or an exported `assertGrantable` from `ledger.ts`. Until then the window is honest (a lost grant reports `credited_minor: null`) but real.
- **No reconciliation job exists for spins whose grant never landed.** The next POST repairs it, but a buyer whose `can_spin` is already false has no way to send that POST — the amount reads null forever. GET is deliberately read-only; a GET that writes to a money ledger is worse. This is the strongest argument for a `SPIN_REWARD` sweep.
- A `prize_type = 'COUPON'` row can still be INSERTed into `ubid_engagement_prize`, and nothing delivers a coupon code. Both wheel surfaces now refuse such a wheel, so the failure is a dark wheel rather than a cheated winner — but it is a whole-surface outage trap for an operator who adds the row without reading the log. Wants `CHECK (prize_type <> 'COUPON')` in the migration until `couponForSpin` is wired.
- `spin()` accepts a caller-supplied `rollValue` that overrides the CSPRNG, and `fraud.ts:guardedSpin` forwards it. No HTTP route reaches either today (`guardedSpin` is unwired), but if one ever does, the caller picks the prize.
- **DELETE THE DEMO PREVIEW WHEEL BEFORE ANY REAL CREDIT IS PAID.** `apps/storefront/src/components/ubid-demo/DemoWheel/` draws a prize in the browser, pays nothing and writes nothing, and says "Demo only — no credit paid" on screen. It is gated by `UBID_WELCOME_WHEEL_DEMO_PREVIEW=true` in the storefront's `.env` (default absent = off). Its odds are a COPY of the live table taken on 2026-12-25 and nothing keeps them in step. Remove the component, its homepage call and the env var; do not leave it behind a flag.
- **The demo popup goes out with the demo wheel.** `DemoWheelPopup.tsx` and `popup-gate.ts` are part of the same delete. Its "once per browser per day" is `localStorage` only — a private window or cleared site data resets it, and nothing server-side records that it was shown. That is fine for a thing that pays nothing and is a lie the moment one does.
- **`next.config.ts` sets `typescript.ignoreBuildErrors: true`, so the storefront build does not typecheck.** `bunx tsc --noEmit` currently reports pre-existing errors in app code (`embla-carousel` has no types, `Cart` vs `StoreCart` promotions, several `string | undefined`). This is the exact class of defect that made the wheel's Spin button never render — the route returned `already_spun` while the component read `can_spin`, and nothing failed. A contract mismatch between the API and the storefront cannot fail a build here.
- **The shared `Modal` molecule has no dialog semantics**: no `role="dialog"`, no `aria-modal`, no Escape handler, no focus trap, and its close control is a `<div>` the keyboard cannot reach. Used by checkout payment, shipping, returns and address selection. The demo popup deliberately does not extend it.
- **Option, not a defect — Route B, a real-geometry wheel.** The demo wheel's 3D is CSS `perspective` + `rotateX` over `spin-wheel`'s flat canvas. Replacing it with three.js (MIT, ~160 kB gzip, lazy-loaded) would give real extruded geometry and real lighting for the same picture. `driver.ts` exists so this is a swap, not a rewrite: export `createThreeDriver` with the same `DemoWheelDriver` interface and nothing above it changes. Only worth doing if the wheel survives into a real launch — which, per the entry above, it must not.
- **A third-party engine is now in the storefront bundle**: `spin-wheel@5.0.2`, MIT, pinned, no install scripts, no network calls, provenance and tarball hash in `docs/ubid/THIRD-PARTY.md`. It declares an *optional* dependency on the native `canvas@2.11.2`, which has an install script; it is not installed here and bun runs no postinstall scripts, but it sits in `bun.lock`'s graph and npm on another machine would build it. Goes out with the demo wheel.
- **The storefront has no browser-level test, and three bugs shipped past a green suite because of it.** The demo wheel's canvas measured 7×6 px and then 0 px high (percentage heights against an `aspect-ratio` box, then an auto-height wrapper), its slice colours were `rgb(var(--token))` strings the canvas silently ignores, and its 20 edge lights were stacked on top of each other at the centre (`translateY(-46.5%)` resolves against the element's own 3 % box). All 39 unit tests passed throughout. A headless browser lives outside the repo at `/home/administrator/ubid-qa-browser` with `shoot.mjs`; it is not wired into CI and nothing stops the same class of bug again.
- **The demo popup had no bounded height**, so at 390 px the result plus the bonus offer was ~1700 px tall inside a dialog that locks body scroll — "No thanks" was off the bottom with no way to reach it. Fixed with `max-h-[92dvh]` and a scrolling body; the header stays put so the demo label is on screen at every scroll position. Worth checking the shared `Modal` molecule for the same shape, since checkout uses it.
- **The demo popup's styling is its own, not the site's.** It renders white-on-dark with inline gradients rather than through uBid's component layer, because it is a dark immersive surface and the storefront has no dark tokens. Nothing else on the site looks like it, and nothing keeps it in step with the palette beyond `resolveToken`. It goes out with the wheel; do not treat it as a pattern to copy.
- **The real welcome wheel now has no entry point on the storefront.** Its home-page band (`WheelTeaser`) and its "Free spin" nav link were removed so the demo popup is the only wheel a visitor can meet. The component and the `/ph/rewards/spin` page both still exist and still work, and `welcome_wheel` is still ON — but nothing links to them. When the demo preview is deleted, the real surface has to be given a way back in or it ships invisible.
- **The SIMULATED banner now covers `ubid.surgechain.io` as well as the raw IP** (`UBID_SIMULATED_BANNER_HOSTS` in the storefront `.env`). It is an env var in an untracked file, so a fresh deployment on another host defaults back to the raw IP only and the domain would show demo data with no notice.

## Catalogue data, found 2026-12-26 while building the Similar items rail

- Category assignments in the seed are wrong in the accessories branch: "Bags"
  holds 4 hats/wallets and no bags, "Headwear" holds 3 pouches/wallets and no
  hats, "Wallets" holds 2 hats and 1 wallet. 9 of those 10 products are
  mis-filed. The shoes branch is 15 right / 8 wrong. Recommendation relevance,
  category pages and breadcrumbs are all only as good as this. Not touched: the
  owner decides, and no row was edited.
- 0 of 180 published products carry a tag, a product type or a collection, and
  there is no brand field anywhere in the product payload. Category plus price
  are the only relevance signals that exist today. "Same brand or style" cannot
  be built until that data exists.
- All 380 variants have manage_inventory = false, so nothing in the catalogue
  can ever read as sold out. The rail's "skip what cannot be bought" filter is
  implemented and tested but removes nothing today. There is no end/expiry
  column on product, so "ended" has no meaning yet either.
- PARKED by the owner on 2026-12-26: "More from this seller" is not built and
  is not scheduled. Products are master-catalogue rows and
  are not owned by a seller; a seller's listings only exist as offers, and there
  is no endpoint that lists a seller's distinct products. Deriving them means
  pulling every offer row for the seller (229 offers to find 33 products for
  Sole Society) on every product page view, and silently missing products once
  a seller outgrows the page limit. Needs a decision, not a workaround.
- components/sections/HomeProductSection and
  components/organisms/HomeProductsCarousel now have no callers anywhere in the
  storefront. Left in place rather than deleted as part of this change.

## Any tracking parameter emptied every category page (fixed 2026-12-26)

/categories/fashion showed 75 listings; /categories/fashion?utm_source=facebook,
?fbclid=..., ?gclid=... and ?ref=newsletter each showed 0. Every ad click,
shared link and newsletter link carries a parameter like one of those, so the
department looked empty to exactly the visitors a campaign had just paid for.

Cause: the listing treated EVERY unrecognised query parameter as a product
attribute filter. Nothing in the catalogue has an attribute called `fbclid`, so
the filter matched nothing. Fixed by filtering URL parameters against the
attribute handles the store actually publishes, and by showing filter chips
only for those, so arriving from an ad no longer renders "Utm_source: facebook"
as a filter the shopper appears to have chosen.

CORRECTION to the earlier entry here: this was first reported as "every
category page shows 0 listings, caused by searchProducts sending seller_id".
That was wrong on both counts. Category pages were never broken for ordinary
visitors; the 0 was produced by the `?wheel=0` parameter used in the test
harness itself, which the listing turned into an attribute filter. The store
API does reject `seller_id`, but the storefront was never sending it.

Still worth keeping from that work: `seller_id` was removed from searchProducts
(no caller ever set it and the API does not accept it), empty filter values are
no longer sent, and a failed search now logs and renders a visible error
instead of an empty grid that is indistinguishable from an empty department.


## Carrier isolation tests failing (pre-existing, found 2026-12-26)

Two tests in the carrier-isolation suite fail on the current branch:

  carrier isolation — J&T first, not J&T only
    > no carrier-specific token appears in shared marketplace code
    > the composition root is the ONLY non-adapter file allowed to name a carrier

They name `apps/api/src/lib/ubid-intake/cli.ts` and
`apps/api/src/lib/ubid-intake/origins.ts`. Both got their `J&T` references in
commit 43da6429 (2026-12-25, the F-30/F-31 intake work). The rule they enforce
is that only the composition root may name a carrier, so that a second carrier
can be added without editing shared code. Either the two files move their
carrier knowledge into an adapter, or the rule is amended deliberately — not
left red.

Full unit run on 2026-12-26: 1921 of 1923 pass; these are the 2.

## The storefront is an open image proxy (found 2026-12-26)

`apps/storefront/next.config.ts` ends its `images.remotePatterns` with
`{ protocol: 'https', hostname: '**' }` — any HTTPS host at all. Every other
entry in the list is dead weight beneath it. That means
`/_next/image?url=https://anything/...` will make this server fetch, resize and
re-serve an arbitrary remote image, on your bandwidth and CPU, under your
domain.

Not changed here: tightening it needs a decision about which hosts the site
must keep supporting. Today the catalogue needs none — all 196 product images
and all 180 thumbnails are local. The only remote images left are seller
avatars on `api.dicebear.com` and seller banners on `picsum.photos`
(5 sellers each), which are themselves worth replacing before launch:
picsum.photos serves random stock photography, so a store's banner is
different on every cache miss.

Also note `dangerouslyAllowSVG: true` on the same config block.
