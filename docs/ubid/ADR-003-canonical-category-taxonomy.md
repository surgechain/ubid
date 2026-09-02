# ADR-003 — uBid's canonical category taxonomy

**Status:** FROZEN by the owner 2026-09-02. Do not modify the department tree unless a real catalogue or import case proves a structural flaw.
**Applied:** 2026-09-02, baseline commit `0266c8bf`. Storefront + catalogue taxonomy only; the frozen
importer (ADR-002) was not modified.

## The problem

The homepage was advertising uBid as a shoe shop. "Shop by category" listed
Sandals, Sneakers, Boots, Sport, Accessories, Slides, Chelsea Boots, Wallets,
Running and Winter Boots — the seeded demo catalogue's own subcategories, which
happened to be the only top-level categories that existed.

The deeper problem is the one that bites later: with no canonical taxonomy, every
importing merchant invents their own. Shopee's "Mobile & Gadgets", Shopify's
"Cell Phones", a spreadsheet's "Smartphones" and another's "Phones &
Accessories" would each arrive as a new top-level department. At a few thousand
SKUs that is unrecoverable by hand.

## Decision

uBid defines its own first-level departments, independent of what any seller or
any import happens to contain. Thirteen of them, in homepage order:

Electronics · Home & Living · Fashion · Beauty & Personal Care · Toys & Games ·
Grocery & Food · Auto & Motorcycle · Sports & Outdoors · Jewelry & Watches ·
Tools & Home Improvement · Health & Wellness · Baby & Kids · Pet Supplies

uBid also defines the second level where it is structural rather than
inventory-driven: Electronics > Phones & Tablets, Computers; Home & Living >
Appliances; Fashion > Men's Fashion, Women's Fashion, Shoes.

**A department exists whether or not anything is listed in it.** It is
information architecture, not a reflection of current stock. An empty department
page says "No listings yet", names what is planned in it, and offers to sell
there — it does not 404 and it never borrows products from elsewhere to look
populated.

## What happened to the seeded categories

Nothing was deleted and no product/category link was touched — 50 links before,
50 after. The seeded categories were re-parented, which moves them in the tree
while every product stays exactly where it was:

```
Fashion
├── Shoes
│   ├── Sneakers ── High Top · Retro · Low Top
│   ├── Sandals  ── Slides · Flip Flops · Clogs
│   ├── Boots    ── Chelsea Boots · Winter Boots · Work Boots
│   └── Sport    ── Football · Running · Basketball
├── Bags
└── Accessories ── Headwear · Wallets
```

"Sport" here is the seeded athletic-*footwear* group, so it sits under Shoes
rather than under Sports & Outdoors. A parent department rolls up its whole
subtree: /categories/shoes lists all 40 shoe listings, not just the zero
attached to the Shoes node itself.

Applied through the admin API (`ops/acceptance/apply-department-taxonomy.py`)
rather than SQL, so Medusa maintains the materialized paths.

## Consequence for the importer — not yet implemented

This taxonomy is the **target** taxonomy for every acquisition channel: CSV,
Shopify, Shopee, WooCommerce and AI store scan. The rule for that work:

- An external source category maps **into** this tree. An import never creates a
  top-level department.
- An unmappable source category resolves to the closest ancestor uBid is
  confident about, and the row is flagged for the seller to confirm — the same
  shadow-mode principle the product matcher already uses: propose, explain,
  never decide silently.
- Category mapping is recorded per source so the same merchant's second import
  behaves like the first.

The importer is frozen at ADR-002 and was not touched here. This section is the
requirement the next importer phase has to satisfy.
