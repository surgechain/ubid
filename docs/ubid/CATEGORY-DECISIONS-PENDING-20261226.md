# Category calls still waiting on the owner

**Date:** 2026-12-26
**Status:** nothing below has been changed. These 11 products are exactly where
they already were.

The 65 confidently mis-filed products in `MISFILED-CATEGORIES-20261226.md` were
re-filed through the Admin API on 2026-12-26. These 11 were held back: the right
destination depends on a judgement the product title does not settle, or the
current placement is defensible under a different reading of the taxonomy. Each
needs a yes or no, not more analysis.

| # | Product | Currently in | Suggested | The case for moving | The case against |
| --- | --- | --- | --- | --- | --- |
| 1 | Cloudpeak Chukka II Boot | Fashion > Shoes > Boots > Chelsea Boots | Fashion > Shoes > Boots | A chukka is an ankle lace-up, not an elastic-gusset Chelsea. | No `Chukka` category exists, and retailers often shelve chukkas with Chelseas. |
| 2 | Cloudpeak Button Boots | Fashion > Shoes > Boots > Chelsea Boots | Fashion > Shoes > Boots > Winter Boots | Sheepskin button boot, same family as the other Cloudpeak boots in Winter Boots. | "Button boot" is a silhouette, not a season; cannot confirm sheepskin from the data. |
| 3 | Tundra Tall Waterproof Boots | Fashion > Shoes > Boots > Work Boots | Fashion > Shoes > Boots > Winter Boots | Tall waterproof boots read as winter/rain boots. | Waterproof work boots are a real product class; current placement may be deliberate. |
| 4 | Cloudpeak Starlet Sandal | Fashion > Shoes > Sandals > Slides | Fashion > Shoes > Sandals | A strappy sandal rather than a backless slide. | A slide is a kind of sandal; depends on whether `Slides` means "backless" strictly. |
| 5 | Meridian Twin-Strap Buckle Sandal | Fashion > Shoes > Sandals > Slides | Fashion > Shoes > Sandals | Buckled two-strap sandal. | Twin-strap footbed sandals are backless and are commonly merchandised as slides. |
| 6 | Marni Red & Black Suit | Fashion > Women's Fashion | Fashion > Men's Fashion | "Suit ensemble" with no gender stated. | Neither title nor description names a gender; could legitimately stay. |
| 7 | Calvin Klein Heel Shoes | Fashion > Women's Fashion | Fashion > Shoes | Footwear that never appears in shoe browsing or shoe recommendations. | Women's heels are defensibly womenswear; ideally dual-filed rather than moved. |
| 8 | Golden Shoes Woman | Fashion > Women's Fashion | Fashion > Shoes | Same: women's footwear outside the Shoes tree. | Same as above. |
| 9 | Red Shoes | Fashion > Women's Fashion | Fashion > Shoes | Same: footwear outside the Shoes tree. | Title and description never say the shoe type or gender. |
| 10 | Pampi Shoes | Fashion > Women's Fashion | Fashion > Shoes | Same: footwear outside the Shoes tree. | "Versatile design … casual occasions" — type and gender both unstated. |
| 11 | Black & Brown Slipper | Fashion > Women's Fashion | Fashion > Shoes | A slipper is footwear, not an apparel item. | **No `Slippers` category exists**, and the same gap blocks `Cloudpeak Disc Slipper` in §2b. |

Product ids, same order:

1. `prod_01M1GV4Q481HHFYHKQB272S208` — Cloudpeak Chukka II Boot
2. `prod_01M1GV4Q49RKPQX7EN6T9EPZVP` — Cloudpeak Button Boots
3. `prod_01M1GV4Q49GHTJP775TMBZJ4RJ` — Tundra Tall Waterproof Boots
4. `prod_01M1GV4Q43D7SESNRAHHRYNWTP` — Cloudpeak Starlet Sandal
5. `prod_01M1GV4Q40XR5MEW9KJ2EXS17C` — Meridian Twin-Strap Buckle Sandal
6. `prod_01MAPRHT3ZK0FEJJV4307NHQWP` — Marni Red & Black Suit
7. `prod_01MAPRHT3ZYBSZKNQVADZK8XSS` — Calvin Klein Heel Shoes
8. `prod_01MAPRHT3ZQ8PQS9AG73K8ER31` — Golden Shoes Woman
9. `prod_01MAPRHT40NQRY4600S64XJF77` — Red Shoes
10. `prod_01MAPRHT40NMR78NYWMHEDQ0CV` — Pampi Shoes
11. `prod_01MAPRHT3ZQNGA10077GSYKRJP` — Black & Brown Slipper

## Three gaps in the taxonomy these expose

ADR-003 freezes the tree unless a real catalogue case proves a structural flaw.
These are those cases, raised for a decision rather than worked around:

- no `Slippers` node under `Fashion > Shoes` (2 products)
- no martial-arts node under `Fashion > Shoes > Sport` (2 Taekwondo products)
- no `Baseball` node under `Fashion > Shoes > Sport` (1 product)

## Three leaves are empty as a result of the 65 corrections

Every product in them belonged elsewhere and nothing moved in:

- `Fashion > Shoes > Sport > Basketball` — held 2 runners and a Taekwondo trainer
- `Fashion > Shoes > Sandals > Flip Flops` — held a sandal, a clog and mule slides
- `Fashion > Shoes > Boots > Chelsea Boots` — held a chukka, button boots, mid
  boots and football cleats

They are legitimate categories with no stock yet. The storefront already renders
an explicit empty-department state rather than an error, so nothing is broken;
decide whether you want them hidden until they have stock.

## How to undo the 65

Through the same Admin API path, no SQL:

    python3 -I ops/catalogue/snapshots/reverse-20261226-092520.py --apply

Without `--apply` it prints what it would restore. The before state is recorded
in `ops/catalogue/snapshots/before-20261226-092520.json`.
