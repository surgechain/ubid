# ADR-010 · Philippine shipping & fulfillment — carrier architecture, J&T first

- **Status** DESIGN + DISCOVERY ONLY. No code, no schema, no credentials.
- **Date** 2026-09-04
- **Supersedes nothing.** Extends F-13 (Logistics / fulfillment), which until now
  read only: `fulfillment_provider = manual_manual`, 0 fulfillments, 0 returns.
- **Lane rule** Stage 1 Payments stays parked at `ae0a087a`. Nothing in this
  document touches the frozen money core, and nothing here requires Xendit.

---

## 1. What was actually audited

Read-only, against the live production database on 155.117.40.122 and the
committed tree. Every claim below carries its evidence; nothing is inferred from
the framework's documentation.

### 1.1 What Mercur already ships — reuse, do not rebuild

| Capability | Where | State |
|---|---|---|
| Seller-scoped fulfillment sets | `packages/core/src/links/fulfillment-set-seller-link.ts` (`isList: true`) | ✅ exists |
| Service zones + geo zones | `vendor/fulfillment-sets/[id]/service-zones` | ✅ 5 sets · 5 zones · **40 geo zones** |
| Shipping options + rules | `vendor/shipping-options`, `.../rules/batch` | ✅ 10 options · 2 profiles |
| Shipping option types | `vendor/shipping-option-types` | ✅ exists |
| Fulfillment providers (list/enable) | `vendor/fulfillment-providers` | ✅ exists |
| Create/cancel fulfillment | `vendor/orders/[id]/fulfillments`, `.../cancel` | ✅ routes exist |
| Shipments (tracking numbers) | `vendor/orders/[id]/fulfillments/[fid]/shipments` | ✅ exists |
| Mark delivered | `.../mark-as-delivered` | ✅ exists |
| Returns, claims, exchanges | `admin/returns`, `vendor/claims/*`, `vendor/exchanges/*`, `vendor/return-reasons` | ✅ routes exist |
| Buyer shipping selection | `store/carts/[id]/shipping-methods`, `store/shipping-options` | ✅ exists |
| Seller Center UI | `packages/vendor/src/hooks/api/{shipping-options,shipping-profiles,fulfillment-sets,fulfillment,fulfillment-providers}.tsx` | ✅ exists |
| Storefront UI | `CartShippingMethodsSection`, `ShippingAddress`, `ubid/DeliveryPreview`, `OrderShipping` | ✅ exists |
| Inventory-aware fulfillment | `workflows/order/workflows/create-order-fulfillment.ts` (reservations, offer→inventory links) | ✅ uBid already customised this |

**Conclusion: uBid needs no fulfillment data model of its own.** The gap is a
carrier, an origin address, and shippable product data — not plumbing.

### 1.2 🔑 The structural fact this lane depends on

```
order_order_seller_seller:  111 links · 111 distinct orders · 4 sellers
one order spanning >1 seller:  0 rows
```

**A multi-seller cart is already split into one order per seller.** Per-seller
shipments are therefore the *natural* unit, not something to engineer — each
shipment attaches to an order that already belongs to exactly one seller. This
is the same structure the payments allocation loader relies on, so shipping and
money will agree on what "this seller's part of the cart" means by construction
rather than by convention.

### 1.3 🚨 What the audit found broken — all credential-free to fix

**🚨🚨 F-30 · No product is shippable. Zero weight, zero dimensions.**
```
product_variant:  307 total · weight 0 · length 0 · width 0 · height 0
```
Not "some are missing" — **not one variant of 307 has any of the four**. Every
carrier prices on chargeable weight (the greater of actual and volumetric).
A J&T rate call today can only be made by inventing a weight, and an invented
weight produces a quote the carrier will not honour at pickup: the courier
reweighs, and the seller or uBid eats the difference. This blocks quoting,
booking and COD alike, and it is the single largest piece of work in the lane
because it is **catalogue data**, not code — 307 variants across a
footwear-only catalogue, plus every future import.

**🚨🚨 F-31 · There is no Philippine origin address anywhere.**
The `seller` table has **no address columns at all** (23 columns audited: name,
handle, email, description, logo, banner, website_url, external_id,
currency_code, status, phone, … — no street, city, province, postal code).
The only addresses in the system are 6 stock locations:
```
Sole Society Warehouse         Berlin     DE
Kickz Corner Warehouse         Amsterdam  NL
Trailhead Outfitters Warehouse Munich     DE
Urban Step Warehouse           Paris      FR
Peak & Pace Warehouse          Madrid     ES
probe-loc                      (empty)
```
A waybill requires a real, serviceable pickup address with a contact name and
phone. uBid cannot produce one for any seller. **A carrier integration cannot
be booked against this**, no matter how good the adapter is.

**🚨 F-32 · The catalogue is European demo data wearing a PH storefront.**
All 5 operational sellers are `currency_code = eur`. Buyers have shipped to
`de` (138) and `ph` (84). PH *is* serviceable — 5 of 40 geo zones are `ph`, one
per seller — but the sellers, warehouses and currency are European seed data.

**⚠️ F-33 · Shipping has never been exercised.**
```
orders 111 · order_shipping_method 111 · fulfillment 0 · return 0
```
Every order picked a shipping method and **not one was ever fulfilled**. Prices
are flat and there are exactly two: `Express Shipping` at 10 (×69) and at 560
(×42), all `price_type = flat`, all `provider_id = manual_manual`.

**⚠️ F-34 · No fulfillment module block exists in `medusa-config.ts`.**
`grep -c fulfillment apps/api/medusa-config.ts` → **0**. The default module and
its `manual` provider are running implicitly. Registering a carrier is a config
change, and that config change is also the point at which a carrier could be
accidentally enabled in production — it must be gated on credentials.

---

## 2. The carrier abstraction — do not invent one

Medusa already defines the interface, and it is a good one. `AbstractFulfillment
ProviderService` (`@medusajs/utils/dist/fulfillment/provider.d.ts`) declares:

```
getIdentifier()            getFulfillmentOptions()      validateFulfillmentData()
validateOption()           canCalculate()               calculatePrice()
createFulfillment()        cancelFulfillment()          createReturnFulfillment()
getShipmentDocuments()     getReturnDocuments()         retrieveDocuments()
```

That maps 1:1 onto what a PH carrier does: serviceability (`validateFulfillment
Data`), live rating (`canCalculate` + `calculatePrice`), booking a waybill
(`createFulfillment` → returns carrier data incl. AWB), voiding it
(`cancelFulfillment`), RTS/return booking (`createReturnFulfillment`), and label
retrieval (`getShipmentDocuments`).

**⚖️ Decision — one module per carrier, all implementing the Medusa interface.**

```
apps/api/src/modules/ubid-carrier/          # shared, carrier-agnostic
  ├── base.ts          UbidCarrierProvider extends AbstractFulfillmentProviderService
  ├── types.ts         Quote, Booking, TrackingEvent, Serviceability, Parcel
  ├── errors.ts        CarrierNotConnected, NotServiceable, RateUnavailable
  └── normalize.ts     carrier status vocabulary → uBid lifecycle states

apps/api/src/modules/ubid-carrier-jt/       # J&T Express PH — FIRST, not ONLY
apps/api/src/modules/ubid-carrier-lbc/      # later
apps/api/src/modules/ubid-carrier-ninjavan/ # later
apps/api/src/modules/ubid-carrier-2go/      # later
apps/api/src/modules/ubid-carrier-flash/    # later
```

Nothing outside `ubid-carrier-jt/` may mention J&T. The test that keeps this
honest is mechanical and belongs in the suite: **`grep -ri "j&t\|jtexpress"
apps/api/src packages/ --exclude-dir=ubid-carrier-jt` must return 0.** A
constant named `JT_` in shared code is the failure this lane is trying to avoid,
and a grep catches it where a code review will not.

**🔑 The normalisation rule.** Carriers do not agree on status vocabularies, and
they never will. Each adapter maps its own strings into **one uBid lifecycle**;
uBid state is never a carrier string passed through. An unrecognised carrier
status maps to `UNKNOWN` and **raises for a human**, it does not silently become
`IN_TRANSIT` — the same "absence of information is not permission" rule the
payments adapter already follows.

**🔑 Prices are quotes, not truth.** A carrier rate is captured at checkout and
**recorded**, exactly like a negotiated price. When the courier reweighs at
pickup and the real cost differs, that is a *new* economic event with its own
ledger entry — never a rewrite of what the buyer was charged. This is the
append-only discipline the money core already enforces, applied to shipping.

---

## 3. Lifecycle map

```
seller onboarding
  └─ pickup address (F-31: does not exist) + contact + phone
     └─ serviceable? ─── carrier serviceability check
                          │
buyer checkout            ▼
  ├─ shipping address (PH: region/province/city/barangay + postal)
  ├─ address validation + serviceability  ──► NOT SERVICEABLE → refuse early,
  │                                            before payment, with a reason
  ├─ parcel built from variant weight/dims (F-30: all zero today)
  ├─ RATE per seller shipment  ── live carrier quote, or flat fallback
  └─ buyer picks service per seller       (multi-seller cart = N quotes)
        │
        ▼
  cart → ONE ORDER PER SELLER (already true, §1.2)
        │
        ▼
  payment authorised ──► [frozen money core: ORDER_PAYMENT → SELLER_GROSS →
                          UBID_COMMISSION → SHIPPING → balance]
        │
        ▼
  seller books shipment  ──► createFulfillment() ──► AWB / waybill number
        ├─ label PDF via getShipmentDocuments()
        └─ pickup scheduled (or seller drop-off at a J&T branch)
        │
        ▼
  TRACKING  ── carrier webhook (preferred) or polling (fallback)
        │        idempotent on (carrier, tracking_no, carrier_event_id)
        ├─ PICKED_UP → IN_TRANSIT → OUT_FOR_DELIVERY → DELIVERED ✅
        ├─ FAILED_DELIVERY (attempt n of N) ──► retry or RTS
        ├─ RTS / RETURN_TO_SENDER ──────────► seller receives, restock decision
        └─ LOST / DAMAGED ─────────────────► claim, compensating ledger entry
        │
        ▼
  DELIVERED ──► starts the payout hold clock (UBID_PAYOUT_HOLD_HOURS)
                 ⚠️ RULING NEEDED — see §6
```

**Multi-seller carts.** N sellers ⇒ N orders ⇒ N shipments ⇒ N waybills ⇒ N
independent tracking streams. A buyer sees one cart and one payment but several
parcels arriving separately, which is the honest thing to show them. One
seller's failed delivery must not change another seller's order state — the
per-seller order split (§1.2) makes that the default rather than a rule to
enforce.

---

## 4. J&T Express Philippines — what is actually verified

**Verified.** J&T operates an API Integration Platform documenting Order
Creation ("place an order from marketplace or ecommerce to J&T, and J&T will
generate the waybill number as feedback"), Tracking, **Tariff Check** (rating),
and Cancel Order. Authentication is a **`MD5, Base64` signature** scheme.
Onboarding runs `Start → Cooperation Agreement → Test API Integration → Mapping
Process → Production API Integration`, with **sandbox credentials issued only
during agreement negotiation** and production keys after verification. A
**geographic data mapping step (district/city/province) is mandatory before
go-live** for both the order and tariff APIs.

**🚨 The documented portal is `developer.jet.co.id` — PT. J&T Indonesia,
Indonesia-only.** Its address model is Indonesian administrative divisions. **No
public J&T *Philippines* developer portal was found.** I am not going to assume
the PH entity exposes the same endpoints, the same signature scheme, or the same
address model as the Indonesian one — that assumption would be discovered at
integration time, after the design had been built on it.

⚠️ **Unresolved until a real PH merchant account exists** — do not design around
guesses: the PH base URL and endpoint set; whether the signature scheme matches
Indonesia's MD5+Base64; the PH address model (region/province/city/**barangay**
is 4 levels, Indonesia's is 3); whether COD remittance is exposed via API or
settled out-of-band; whether tracking is push (webhook) or pull-only; pickup
scheduling availability; and the exact serviceability/rate call shapes.

**Tracking has a credential-free fallback.** Aggregators track J&T PH without a
J&T contract — TrackingMore documents **webhook** delivery ("automated tracking
updates delivered to your webhook endpoint whenever your J&T Express Philippines
shipment status changes") plus polling modes. AfterShip publishes a J&T PH API
but its page returned **403** to this audit, so I have not verified its terms.
⚠️ Aggregators track; **they do not create waybills**. They can de-risk the
tracking half only. Booking still requires the J&T merchant relationship.

**⛔ External dependency (owner action, same shape as Xendit):** a J&T Express
**Philippines** merchant account, a signed cooperation agreement, sandbox
credentials, the PH API specification, and the district/city/province mapping
file. **This blocks booking and rating. It does not block §7.**

---

## 5. What gets built

**Schema** (all additive; no existing table altered):
- `ubid_seller_pickup_address` — origin per seller: contact name, phone, region,
  province, city, **barangay**, street, postal code, landmark, carrier-specific
  location codes (`jt_area_code` etc.), plus `serviceable_by` per carrier and
  `verified_at`. Closes F-31. Kept out of `seller` deliberately: a seller may
  ship from several origins later, and one-address-per-seller would have to be
  undone.
- `ubid_shipment` — one row per seller shipment: order_id, seller_id, carrier,
  service level, AWB, label ref, quoted vs actual cost, weight declared vs
  charged, current state, timestamps per transition.
- `ubid_shipment_event` — append-only carrier events,
  **`UNIQUE(carrier, carrier_event_id)`**, raw payload retained. Same inbox
  discipline as `ubid_payment_event`: verify → persist → acknowledge → process.
- `ubid_carrier_account` — per-carrier credential *state* (never secrets):
  connected, sandbox/production, last sync, restriction reason.
- Product/variant: populate the existing `weight/length/width/height` columns —
  they exist and are empty. Closes F-30. **Plus a validation gate: a variant
  with no weight cannot be published to a carrier-rated shipping option.**

**APIs**: `POST /ubid/carriers/webhook/[carrier]` (mirrors the payments webhook
exactly — signature-verified, persist-then-200, async processing);
`vendor/shipments/*` for the seller; `store/shipping-quote` for checkout.

**Seller controls**: pickup address management, carrier opt-in per seller, label
printing, pickup scheduling, RTS handling, and a shipment list. The Seller
Center hooks for shipping options and fulfillment already exist (§1.1) and
extend rather than get replaced.

**Buyer UX**: per-seller quotes at checkout with delivery estimates, a
serviceability refusal *before* payment rather than after, and per-parcel
tracking on the order page. `CartShippingMethodsSection` and `DeliveryPreview`
already exist to build on.

---

## 6. ⚖️ Rulings owed before implementation

1. **COD — the big one.** COD is table stakes in PH retail, and it inverts the
   money architecture: the *courier* collects cash and remits it later, so money
   arrives from the carrier, not the payment provider. That is a second
   settlement path into a ledger whose authority model was frozen around a
   payment provider. It is representable (`ORDER_PAYMENT` on remittance,
   `SHIPPING` for the COD fee) but **the authority question — what makes a COD
   collection real, and who bears the loss when remittance disagrees with the
   waybill — is a ruling, not an implementation detail.** ⛔ Not designed here.
2. **Who pays shipping** — buyer, seller, or split; and whether uBid subsidises.
   F-13 already lists this as owed and it is still owed.
3. **Reweigh liability** — the courier's chargeable weight will differ from the
   quote. Seller absorbs, uBid absorbs, or buyer is re-charged.
4. **Payout hold trigger** — currently `UBID_PAYOUT_HOLD_HOURS` from capture.
   Should the clock instead start at **DELIVERED**? That is the buyer-protection
   answer and it makes shipping a money-authority input. Cross-lane: touches the
   frozen core's inputs, though not its invariants.
5. **Failed delivery policy** — attempts before RTS, who pays return freight.
6. **Serviceability refusal** — refuse checkout, or allow with a warning.

---

## 7. ✅ Work that can proceed immediately — no J&T credentials required

Ordered so that nothing waits on the merchant agreement:

1. **Catalogue shippability (F-30)** — weight/dims for 307 variants, an import
   path that requires them, and the publish-time validation gate. Largest item,
   entirely credential-free, and **blocks every carrier equally** — it is not
   J&T-specific work.
2. **Seller pickup address (F-31)** — schema, Seller Center UI, PH address model
   with barangay, validation. Also blocks every carrier.
3. **The carrier abstraction (§2)** — base module, types, normalisation, the
   anti-hard-coding grep test, and a `manual`/mock carrier proving the interface
   end to end without any network call.
4. **Shipment + event schema, and the webhook inbox** — reusing the payments
   inbox discipline that is already proven (verify → persist → 200 → async).
5. **PH address reference data** — region/province/city/barangay, needed for
   J&T's mandatory mapping step whichever entity we integrate with.
6. **Failure matrix + acceptance tests against the mock carrier** — every branch
   in §3 provable before a real carrier exists.

**Blocked on the merchant agreement only:** live rating, real waybill creation,
pickup scheduling, real tracking webhooks, COD remittance.

**Failure matrix** (all provable against the mock carrier): duplicate tracking
webhook ⇒ no duplicate state change; out-of-order events ⇒ no regression from
DELIVERED back to IN_TRANSIT; unknown carrier status ⇒ `UNKNOWN` + raise, never
a guess; booking timeout with an AWB actually created ⇒ no orphan waybill, no
double booking; cancel after pickup ⇒ refused; RTS ⇒ seller notified and stock
decision recorded; carrier down ⇒ checkout degrades to flat rate, never
silently prices at 0; multi-seller cart where one seller is unserviceable ⇒ the
other sellers still check out.

---

## 8. Sequence

**Phase A (now, credential-free):** items 1–6 above.
**Phase B (on J&T PH credentials):** implement `ubid-carrier-jt` against the
real sandbox, prove the failure matrix against the live carrier, then close.
**Phase C (later):** LBC / Ninja Van / 2GO / Flash behind the same interface —
each one a new module and zero changes to anything above it. That is the test
of whether §2 was designed correctly.

**⛔ Not in scope:** payments (parked at `ae0a087a`), F-27/F-28/F-29,
marketplace features, Deal Check, Flash Deals.

---

# 9. Implementation record — Phase A (credential-free) BUILT

Everything in §7 that does not require a carrier agreement is built and proven
against a mock carrier. No credentials, no network calls, no carrier contacted.

## 9.1 What shipped

| Area | Where |
|---|---|
| Schema | `ops/migrations/2026-09-04-ubid-shipping.sql` — 5 additive tables |
| Units | `apps/api/src/lib/ubid-shipping/units.ts` |
| F-30 shippability | `.../shippability.ts` |
| F-31 origin | `.../origin.ts` |
| Carrier contract | `.../carrier/base.ts` |
| Status normalisation | `.../carrier/normalize.ts` |
| Mock PH carrier | `.../carrier/mock-ph.ts` |
| Event inbox | `.../inbox.ts` |
| Event processing | `.../process.ts` |
| Rating | `.../quote.ts` |
| Booking | `.../booking.ts` |

## 9.2 Decisions the implementation forced, and why

**Integer units end to end — grams and millimetres.** The money core learned
that a float surviving two conversions stops reconciling; a parcel has the same
property with a sharper edge, because the courier re-weighs at pickup and the
difference becomes a bill. `requirePositiveInt` refuses zero, negatives,
fractions and non-finite values, and **zero is treated as wrong rather than
missing** — a 0 g parcel would rate at the carrier's minimum and then be
re-weighed.

**Volumetric weight reduces exactly.** volumetric_kg = (L×W×H in cm)/divisor,
and the three tenths from mm→cm cancel against the kg→g thousand, so
volumetric_grams = (L_mm × W_mm × H_mm) / divisor. Rounded **up**: every
carrier rounds a part-unit in its own favour, and a quote that rounds down
fails at pickup. The divisor defaults to 3500 but is a parameter, because it is
a carrier's commercial term rather than a law of physics.

**A weight without dimensions is INCOMPLETE, not SHIPPABLE.** This is the
subtle one and it has its own test. A Shopify import supplies grams and no
dimensions, and it is tempting to call that "good enough". It is not: without
dimensions there is no volumetric figure, and for a light bulky parcel —
which is most footwear, this catalogue's entire stock — volumetric is the
number that bills.

**An unrecognised weight unit is dropped, never guessed.** A pound read as a
kilogram is a 2.2× error that looks entirely plausible in a table.

**Measurements with no stated source stay INCOMPLETE.** Numbers nobody will
vouch for are precisely the defect F-30 exists to prevent, so `source = UNSET`
blocks publication even when all four values are present.

**Combining items over-estimates deliberately.** Weight adds; the footprint is
the largest item's and heights stack. Stacking is a packing problem no
marketplace can solve from a variant table, and over-estimating costs a few
pesos while under-estimating costs a failed pickup.

**UNKNOWN serviceability is refused as firmly as NOT_SERVICEABLE.** "We have
not checked" is not "it is fine" — the same rule the payments adapter applies
to an unrecognised provider status.

**Never quote ₱0.** A rating failure either answers with an explicitly
configured fallback, **flagged `is_fallback: true` and labelled "(estimated)"**
so nothing downstream mistakes it for a live rate, or refuses. A carrier that
returns no priced service has not quoted — that is not free shipping. An
**unserviceable** route is refused outright even when a fallback exists,
because a fallback price would promise a delivery no carrier has agreed to make.

**Booking keys are derived from the order, not a clock or counter**, so a retry
after a crash produces the same key and collides instead of duplicating.

**Orphan waybill recovery.** A booking call that times out may still have
created a waybill; retrying blindly gives the seller two waybills for one
parcel and they pay for both. `BookingFailed.possibly_created` drives a
`findBooking` lookup **before** any second attempt.

## 9.3 🚨 A real defect the tests caught

The first version of `processEvent` ordered same-stage events by comparing the
carrier's `occurred_at` against the shipment row's `updated_at`. **Those are two
different clocks.** A genuine second delivery attempt, reported by the carrier
with a timestamp from hours earlier, read as *stale* and was discarded — so a
real re-delivery would silently never appear.

Fixed by giving the shipment a `last_event_at` column holding the carrier's own
clock, and comparing carrier time to carrier time. A missing prior timestamp now
means "no basis to call this stale" and applies, while an event with **no**
timestamp cannot reorder a stage on a guess and is refused.

## 9.4 Evidence

- **92 assertions, 3 suites, all passing** — 48 pure, 31 database, 13 isolation
- **252 assertions across 17 suites** for the whole uBid unit surface, so the
  money lane is proven un-regressed rather than assumed to be
- **19/19 mutation controls killed** across units, shippability, origin,
  normalisation, rating, booking and the inbox
- **🚨 One mutation SURVIVED the first round** — removing the "event has no
  waybill" guard broke no test. An unattributable event would then have been
  left retryable, so the sweep would pick it up on every pass for ever while it
  could never succeed. An assertion was added (it must be REFUSED terminally and
  must not appear in the pending list) and the mutant now dies.
- **🚨 The mutation run was killed mid-flight by my own timeout and left a
  mutant in the tree** (`booking.ts`, orphan recovery disabled, with its `.bak`
  beside it). Caught by checking for stray backups and mutant text before
  committing, restored, and the suite re-run green to prove the tree was clean.
  This lane has shipped a committed mutant before; the check is not optional
- The **carrier-isolation guard is executable**, not prose: it scans every
  `apps/api/src` file for carrier tokens and fails if one appears outside a
  carrier's own module. Its positive control caught a vacuous version of itself
  — the first `ROOT` path was one directory short, so it scanned **0 files and
  passed**. The control now asserts it found source before asserting it found
  no offenders.
- Migration applied to production: 5 tables, **all 0 rows**. Nothing has shipped.

## 9.5 Failure matrix — proven against the mock carrier

| Scenario | Proven behaviour |
|---|---|
| Duplicate event (same id) | Inbox refuses the second copy; one row |
| Duplicate meaning (new id, same status) | `IGNORED / duplicate`; no state change |
| Out-of-order event | `IGNORED / stale`; never walks backwards |
| Late event after DELIVERED | `IGNORED / terminal`; parcel stays delivered |
| Unknown carrier status | `REFUSED`; never becomes IN_TRANSIT or DELIVERED |
| Unverified event | `REFUSED` before touching shipment state |
| Event before its booking commits | `FAILED` and retried, not discarded; converges on sweep |
| Repeated reconciliation | Second and third passes apply 0; state identical |
| Booking timeout, waybill created | Orphan recovered; one shipment, one waybill |
| Booking timeout, no waybill | Stays `DRAFT`, never `BOOKED`; reason recorded |
| Cancel before pickup | Cancelled |
| Cancel after pickup | Refused with a reason; state untouched |
| Failed delivery then genuine retry | Applied, ordered by the carrier's clock |
| RTS | FAILED_DELIVERY → RETURNING → RETURNED |
| Seller with no origin | Fails closed; no shipment row created |
| Seller with unverified origin | Fails closed before any carrier call |
| Unserviceable destination | Refused; no fallback price offered |
| Carrier rating unavailable | Refuses, or flagged fallback — never ₱0 |
| Carrier not connected / unregistered | Raises; no stub success |
| Zero / negative / fractional measurements | Refused in code and in DDL |

## 9.6 Multi-seller isolation — proven

Six assertions, each checking the *other* seller as well as the acting one:
independent shipments and waybills; one seller's DELIVERY leaves the other
`BOOKED`; one seller's RTS to RETURNED leaves the other `BOOKED`; one seller's
cancellation leaves the other `BOOKED`; one seller failing to book does not stop
the other; and an event for one waybill is never applied to another seller's
shipment. Plus, at the quoting layer, an unserviceable seller returns its own
error while the others are quoted normally.

## 9.7 ⛔ Still J&T-specific, still blocked

Live rating, real waybill creation, pickup scheduling, real tracking webhooks
and COD remittance need the J&T **Philippines** merchant agreement, sandbox
credentials, the PH API specification and the district/city/province mapping.
When those arrive, `ubid-carrier-jt` implements the same `UbidCarrier` contract
the mock already satisfies — the fulfillment design does not change.

**Nothing verified about J&T Indonesia has been copied into a PH assumption.**
The mock carrier is deliberately not a J&T simulator, because a mock built to
match unverified assumptions would quietly become the specification.

## 9.8 COD — capability only, as ruled

`CarrierCapabilities.cod` exists so a carrier can *declare* it collects cash.
**No COD ledger posting, remittance or settlement logic was written.** Courier
collection introduces a second source of financial truth into a ledger whose
authority model was frozen around a payment provider, and that is an owner
ruling (§6.1), not an implementation detail.

---

# 10. Implementation record — Phase B (credential-free) BUILT

Phase B closes every remaining shipping item that needs neither J&T credentials
nor fabricated production data.

## 10.1 F-34 · Carrier registration through Medusa

Providers are registered in `medusa-config.ts` under `@medusajs/medusa/fulfillment`,
alongside the upstream `manual` provider (kept — the 111 existing orders were
placed against it and removing it would strand them). `UbidCarrierFulfillmentService`
extends Medusa's `AbstractFulfillmentProviderService`, so **Medusa stays the
fulfillment authority** and this class delegates only carrier-facing work.

**Registering a provider is not enabling a carrier.** Without a registered,
credentialed carrier every operation raises `CarrierNotConnected` — validate,
price, create, cancel and label all refuse, while `getFulfillmentOptions` still
answers so an operator can *see* the provider is inert.

**⛔ No production path reaches the mock.** Two independent gates in two
independent places: `medusa-config` omits the provider entirely unless
`UBID_ENABLE_MOCK_CARRIER === 'true'` **and** `NODE_ENV !== 'production'`, and
`bootstrapCarriers` applies the same pair at runtime. `assertMockNotInProduction`
refuses startup outright if production is configured with the mock enabled,
because a simulator would issue waybills for parcels no courier will collect.

**🚨 A real gap the integration suite found, that reading the code did not.**
Registering a fulfillment provider does **not** stop a seller creating a shipping
option through it: a flat-price option is created **without the provider's
`validateOption` ever being consulted**. Bare Medusa returned `201` for an option
backed by a carrier that does not exist — the marketplace would have sold
shipping nothing could fulfil. Closed by `refuseUnreachableCarrierOption`, a
middleware on `POST /vendor/shipping-options`, because that is the layer actually
on the request path. Recorded as **F-37**.

## 10.2 The lifecycle, proven through the real application path

`integration-tests/http/shipping/vendor/ph-fulfillment-lifecycle.spec.ts` drives
the actual Mercur HTTP surface — vendor stock locations, fulfillment sets, PH
service zones, shipping options, offers, a store cart, cart completion, and
`POST /vendor/orders/:id/fulfillments` — not the carrier library in isolation.

**5/5 passing**, covering: providers are registered with Medusa; a multi-seller
cart becomes **two independent seller orders**; seller A fulfils through the real
vendor route; a carrier booking produces an AWB; tracking runs
`PICKED_UP → IN_TRANSIT → OUT_FOR_DELIVERY → DELIVERED` with `delivered_at`
stamped; **seller B has zero shipments and can still fulfil afterwards**; RTS
runs `FAILED_DELIVERY → RETURNING → RETURNED`; and a seller with no PH origin
cannot book, with **no shipment row written**.

⚠️ **MOCK PROVEN, NOT REAL CARRIER PROVEN.** Every carrier interaction is the
deterministic mock. Nothing here is evidence that a J&T Philippines shipment has
ever been created.

**⚠️ A limit of the harness, stated rather than papered over.** The integration
runner boots Mercur core with `integration-tests/src` as its source root, so
**`apps/api` routes, middlewares and subscribers are not on its request path**.
The vendor data-entry routes and the option guard therefore cannot be exercised
from that suite and are proven in the unit suite instead. This is why F-37 is
recorded as a finding *and* separately unit-tested, rather than asserted in the
integration spec where it would silently prove nothing.

## 10.3 F-30 / F-31 · How real data gets in

Entry paths built, **no data fabricated**:
- `POST /vendor/shipping/pickup-addresses` (+ `[id]`, GET list) — the seller's
  own origins. Validation refuses a blank barangay, a non-four-digit PH postal
  code and an unreachable PH phone, and **names the missing field** so a seller
  is not left to guess one.
- `POST /vendor/shipping/variants` — measurements. `shippable_state` is
  **derived**, never accepted from the request except the two deliberate
  declarations; a client able to post `SHIPPABLE` could declare an unmeasured
  product shippable, which is the entire defect.
- `applyImportedShipping` — the import path. Proven end to end: a Shopify variant
  with grams and no dimensions is stored with its weight and stays **INCOMPLETE**.

**🔑 Editing an address revokes its carrier confirmation** — the address that was
verified is not the address now stored, so `serviceability` returns to `UNKNOWN`.

**🔑 Seller isolation is enforced twice**, and proven: a scoped `SELECT` and a
scoped `UPDATE`. Removing either alone changes nothing observable (the other
holds); removing **both** fails the suite. One seller's attempt on another's
address returns *not found*, not *forbidden* — the query is scoped, so it cannot
even observe that the row exists.

**Still owed, and deliberately not invented:** measurements for the 307 real
variants, and real PH pickup addresses from real sellers. Production
`ubid_variant_shipping` and `ubid_seller_pickup_address` are both **0 rows**.

## 10.4 F-32 · Test fixtures, not mutated production data

The lifecycle suite creates sellers named `TESTFIXTURE-PH-DO-NOT-USE …` in its
own throwaway database. **Production's five European sellers were not touched,
renamed, or relocated to the Philippines.**

## 10.5 F-36 · The harness credential

`.env.test` named `postgres` with the placeholder password `postgres`, which no
longer authenticates. Because every database-backed spec creates its scratch
database in `beforeAll`, this failed twenty specs at once with identical auth
errors — the shape most likely to make someone "fix" working code.

`.env.test` is **tracked in git**, so committing the working password would have
published a live credential. Instead the file names the working role (`mercur`)
and **requires the password from the environment**, and `setup.js` now fails
once, loudly, with the exact command to use. Proof it was the blocker: the
existing `shipping-profiles` integration suite went **14 failed → 14 passed**.

## 10.6 Evidence

- **296 unit assertions across 20 suites**, all passing
- **5 integration assertions**, all passing, through the real application path
- **12 Phase B mutation controls: 10 killed.** The two survivors are equivalent
  under defence in depth — each seller-scoping layer is unobservable while the
  other holds — and a combined mutant removing **both** is killed, which is the
  assertion that actually proves isolation.
- **0 new lint errors**
- **Production config boot-verified**: `medusa start` on a spare port reported
  `Server is ready` and served `/health` 200 with the new fulfillment providers.
  🚨 The first version of that config referenced `@medusajs/fulfillment-manual`,
  which **resolves from nowhere in this repo** — it would have broken the API at
  boot. Caught before commit; the correct specifier is
  `@medusajs/medusa/fulfillment-manual`.

## 10.7 ⛔ Unchanged

Payments remain parked at `ae0a087a`; the frozen money core is untouched. COD is
still capability-only — no remittance or ledger logic. Everything requiring the
J&T Philippines merchant agreement or API specification remains **UNVERIFIED**,
and nothing verified about J&T Indonesia has been copied into a PH assumption.
