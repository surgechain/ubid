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
