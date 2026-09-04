# ADR-007 — Deal Check V2: Best Executable Deal Across Sellers

**Status: RECORDED, NOT STARTED.** No design ruling has been made and no code exists. This document
exists so V2 is a deliberate decision later rather than something that arrives as an implementation
detail of V1.

## Objective

> One buyer action asks uBid to find the **best immediately executable deal** among eligible sellers
> of the same canonical product.

V1 (shipped) negotiates **the listing the buyer is looking at**. V2 asks the question the consumer
promise actually implies:

```
  V1   buyer → one SellerOffer → Deal Check → that seller's mandate
  V2   buyer → CanonicalProduct → eligible SellerOffers
                                → price + promotion + bargaining opportunity
                                → best executable deal
```

Worked example — the same phone from six sellers:

| Seller | Listed | Existing deal | Deal Check result |
|---|---|---|---|
| A | ₱25,500 | — | ₱23,900 |
| B | ₱24,900 | ₱23,800 Flash Deal | ₱23,800 |
| C | ₱24,500 | — | **₱23,500** |
| D | ₱26,000 | — | no better deal |

> **Best uBid deal: ₱23,500 — you save ₱2,000 on the highest listed price.**

That is when *"check uBid before you buy"* becomes a behaviour rather than a slogan.

## Why the seam already exists

V1 was built so V2 does not require changing the layers beneath it:

- **PriceProposal** targets one SellerOffer and stays that way. V2 creates one negotiation per
  candidate listing; it does not invent a cross-seller proposal.
- **The Bargaining Engine** is a pure function over one listing's mandate. V2 calls it N times.
  Each seller's mandate authorises only their own listing, and nothing about seller A's floor
  informs the decision on seller B's.
- **Deal Check** is the only layer that changes: it fans out, ranks the results, and presents the
  best executable price.

## What must be decided before it is built

These are the reasons it is not V1, and each needs an explicit ruling:

1. **Fairness between sellers.** One buyer action would put several sellers into simultaneous
   negotiation for one sale. Which listings are eligible, how many, and in what order? A naive
   "ask everyone" turns every Deal Check into a reverse auction the sellers never opted into.
2. **Consent.** A mandate today authorises automated negotiation on *that seller's listing*. It does
   not obviously authorise entering a race against five competitors. This may need a distinct grant.
3. **Abuse economics.** One buyer action becoming N negotiations multiplies the probing surface by
   N and the rate-limit accounting has to move up a level, to the buyer and the product rather than
   the buyer and the listing.
4. **Entitlement hygiene.** Fanning out could issue several entitlements for one intended purchase.
   They must expire cleanly, and the buyer must not be able to hold six sellers' best prices open.
5. **Presentation.** "You save ₱2,000 on the highest listed price" is a comparison uBid is making on
   a seller's behalf. The savings claim has to be true, defensible and not quietly unflattering to
   the sellers who did offer their best.

## Not in scope now

V1 remains: one listing, one mandate, one negotiation. Nothing in the shipped code should grow a
cross-seller branch until these rulings exist.
