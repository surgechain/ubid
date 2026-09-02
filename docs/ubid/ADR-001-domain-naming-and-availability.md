# ADR-001 — uBid domain naming and availability model

Status: **ACCEPTED — names reserved, nothing implemented**
Date: 2026-09-02
Applies to: every uBid extension built on top of Mercur / Medusa

## 1. Why this exists

Mercur already uses the word `offer` for a first-class, load-bearing schema concept.
uBid intends to build buyer-initiated negotiation, which is the opposite direction of
the same word. Reusing `offer` for both would leave the schema permanently ambiguous,
so the vocabulary is fixed here **before** any of it is built.

## 2. Reserved names

| Name | Meaning | Direction | Status |
|---|---|---|---|
| `SellerOffer` | A seller's commercial listing of a variant: price, stock, SKU, shipping profile. **This is Mercur's existing `offer` entity** — the name is reserved to describe it, not to rename it. | seller → market | EXISTS (Mercur) |
| `PriceProposal` | A buyer's price proposal to **one** seller against **one** SellerOffer. Negotiation on an existing listing. | buyer → one seller | RESERVED — not implemented |
| `BuyerRequest` | A buyer's statement of demand that is not tied to any listing ("wanted"). | buyer → market | RESERVED — not implemented |
| `SellerBid` | A seller's response to a BuyerRequest. | seller → one buyer | RESERVED — not implemented |

### Hard rules

1. **Never use the bare word `offer`** for anything buyer-initiated — not in a table, a
   column, an API path, a payload field, a workflow name or a UI string. In this codebase
   `offer` already means SellerOffer and always will.
2. `PriceProposal` references a `SellerOffer`. `SellerBid` references a `BuyerRequest`.
   Neither is a subtype of the other; they are separate objects with separate lifecycles.
3. An accepted `PriceProposal` or `SellerBid` must resolve into the **existing** commerce
   path — cart line → order → reservation. It must not create a second money model.

## 3. Object graph

```
CanonicalProduct
    └── ProductVariant
            └── SellerOffer          (Mercur `offer` — seller, price, stock)
                    └── PriceProposal   (uBid — buyer negotiates this listing)

BuyerRequest                          (uBid — buyer demand, no listing yet)
    └── SellerBid                     (uBid — seller answers the demand)
```

## 4. Availability and reservation — how it actually works today

Verified on the live deployment 2026-09-02. **Read this before touching checkout or
negotiation**, because any accepted proposal or bid has to pass through it.

```
offer ──1:N── offer_inventory_item ──1:1── inventory_item ──1:N── inventory_level
                (required_quantity)                                (stocked_quantity,
                                                                    reserved_quantity)
```

- **Stock hangs off the SellerOffer, not the variant.** 1,107 offers → 1,107
  `offer_inventory_item` rows → 1,107 `inventory_item` → 1,107 `inventory_level`.
- `offer_inventory_item.required_quantity` (default 1) is how many units of the
  inventory item one unit of the offer consumes. A bundle would set it higher.
- **Order placement reserves.** Completing a checkout wrote `reservation_item` rows
  bound to `line_item_id`, and raised `inventory_level.reserved_quantity`.
  Observed: 4 orders → 4 reservation_item rows → two inventory levels at
  `reserved_quantity = 2`.
- `stocked_quantity` is **not** decremented at order time; it moves on fulfillment.
  Sellable quantity is therefore `stocked_quantity - reserved_quantity`.
- `product_variant.manage_inventory` is `false` for every seeded variant, which is why
  `/store/products` returns `inventory_quantity: null`. That is a **store API surface**
  fact, not an absence of inventory control. Variant-level tracking and offer-level
  tracking are two different mechanisms; uBid uses the offer-level one.
- NOT YET TESTED: the oversell boundary. Seeded stock is 1,000,000 per offer, so no test
  has driven availability to zero. Before launch, prove that a cart cannot exceed
  `stocked_quantity - reserved_quantity`.

### Consequence for negotiation

A `PriceProposal` or `SellerBid` that is accepted must convert into a cart line against
the **SellerOffer**, so that the existing reservation path runs. Accepting a proposal
must never mint an order that bypasses `reservation_item`, or two buyers can be sold
the same unit.

## 5. Implementation rules

- Build uBid concepts as a **Medusa module / Mercur plugin beside `@mercurjs/core`**,
  never as a fork of it. The tree is a bun workspace; a fork turns every upstream
  release into a merge conflict.
- Keep the transport conventions: `x-publishable-api-key` on `/store/*`,
  `x-seller-id` on `/vendor/*`. Both are middleware-enforced.
- New buyer-facing routes belong under `/store/*`; new seller-facing routes under
  `/vendor/*`. Do not invent a third namespace.
- Money stays in Medusa's order/payment primitives. Commission already works via
  `commission_line`; a negotiated price is a price, not a new settlement mechanism.

## 6. Open questions — decide before implementation

1. Does a `PriceProposal` bind the seller's stock while it is open (soft reservation),
   or is it purely advisory until accepted?
2. Expiry: do proposals and bids auto-expire, and who is notified?
3. Can a seller counter a `PriceProposal`, or only accept/reject? A counter makes the
   object a thread, not a row.
4. Does a `BuyerRequest` become public to all sellers, or is it routed by category?
5. Are negotiated prices visible in the public catalogue, or private to the two parties?
