# Mis-filed product categories — full catalogue scan

**Date:** 2026-12-26
**Scope:** all 180 published, non-deleted products in the uBid catalogue
**Mode:** READ-ONLY. Nothing was changed. This document is a proposal for owner approval.
**Why now:** the product page's "Similar items" rail ranks by the category tree, and breadcrumbs
and category browsing read from the same links. A product in the wrong category damages all three.

---

## 1. Summary

| Bucket | Products |
| --- | ---: |
| Scanned (published, not deleted) | **180** |
| **Confidently mis-filed** | **65** |
| **Uncertain / judgement call** | **11** |
| Correct department but coarse (demo data, no change proposed) | 79 |
| Correct and specific | 25 |

The 65 + 11 = 76 flagged products break down by source:

| Source | Products | Confident | Uncertain | OK |
| --- | ---: | ---: | ---: | ---: |
| Seed catalogue (Fashion > Accessories / Bags / Shoes) | 50 | 29 | 5 | 16 |
| Demo data on `Home & Living` | 67 | 26 | 0 | 41 (coarse) |
| Demo data on `Fashion` + `Fashion > Women's Fashion` | 25 | 10 | 6 | 9 |
| Demo data on `Electronics` | 38 | 0 | 0 | 38 (coarse) |

### Method

Every published product was pulled from Postgres with its full category path
(`product` ⋈ `product_category_product` ⋈ recursive `product_category`), 205 product–category
links over 180 products (25 demo fashion products carry two links: `Fashion` and
`Fashion > Women's Fashion`). Each link was judged against the title; the `description` column
was read for all 180 products and used wherever the title alone was ambiguous. For the 50 seed
products the descriptions carry no information beyond a colourway ("… in Chocolate Brown"), so
those calls rest on the title. The category tree was taken from the live `product_category` table
and cross-checked against `docs/ubid/ADR-003-canonical-category-taxonomy.md`.

### The rules applied

- **Confidently mis-filed** — the assigned category names a specific kind of product and the item
  is plainly a different kind (a trucker hat in `Wallets`, firm-ground football cleats in
  `Chelsea Boots`), **or** the item sits in the wrong top-level department when a correct
  department already exists (fresh produce in `Home & Living` while `Grocery & Food` exists;
  men's shirts in `Women's Fashion` while `Men's Fashion` exists).
- **Coarse but not wrong** — the department is right and either no sub-category exists or the
  existing sub-category is simply unused. A vacuum cleaner in `Home & Living` is correct, just
  imprecise. These are **not** counted as mis-filed and are **not** listed row by row; see §4.
- **Uncertain** — the item is clearly not where it is, but the correct destination depends on a
  styling judgement the title does not settle (chukka vs. Chelsea), or the current placement is
  defensible under a different reading of the taxonomy.
- **No invented categories.** Every "proposed category" below exists today in `product_category`.
  Where nothing suitable exists, the cell says so and names what would be needed.
- A product can hold several category links; the table names the **specific link** that is wrong.
  For the demo fashion products the wrong link is `Fashion > Women's Fashion`; their second link
  on the `Fashion` root is redundant but not wrong, so it is left alone.

---

## 2. Confidently mis-filed (65)

### 2a. Fashion > Accessories and Fashion > Bags — 9 of 10 products wrong

Only one product in this whole branch is correctly filed (`Cottonwood Flag Wallet`). `Bags`
currently contains no bags at all, and `Headwear` contains no headwear at all.

| Product id | Title | Current category | Proposed category | Reason |
| --- | --- | --- | --- | --- |
| `prod_01M1GV4Q4G0NZN83XGEGTM7AYN` | Cottonwood Flag Pouch | Fashion > Accessories > Headwear | Fashion > Bags | A pouch is a small bag, not headwear (no `Pouches` category exists). |
| `prod_01M1GV4Q4FB95PV4A54EG7JHQM` | Cottonwood Watermelon Pouch | Fashion > Accessories > Headwear | Fashion > Bags | Same: a pouch, not headwear. |
| `prod_01M1GV4Q4GYSSEYGP4ND00MHPQ` | Cottonwood Watermelon Wallet | Fashion > Accessories > Headwear | Fashion > Accessories > Wallets | A wallet filed under headwear. |
| `prod_01M1GV4Q4HXHW9SN51QM0AZ4Q8` | Cottonwood Slogan Trucker Hat | Fashion > Accessories > Wallets | Fashion > Accessories > Headwear | A trucker hat filed under wallets. |
| `prod_01M1GV4Q4G2GW7SZET6198K8JT` | Union Standard Reversible Bucket Hat | Fashion > Accessories > Wallets | Fashion > Accessories > Headwear | A bucket hat filed under wallets. |
| `prod_01M1GV4Q4G6DK2TR3YTGFGQJWG` | Cottonwood Classic Cap | Fashion > Bags | Fashion > Accessories > Headwear | A cap filed under bags. |
| `prod_01M1GV4Q4GYA5ZPG09YEZ8GZ2Y` | Cottonwood Flag Zip Wallet | Fashion > Bags | Fashion > Accessories > Wallets | A zip wallet filed under bags. |
| `prod_01M1GV4Q4H6B78RQ6DPY6Y67XC` | Cottonwood Meadow Trucker Cap | Fashion > Bags | Fashion > Accessories > Headwear | A trucker cap filed under bags. |
| `prod_01M1GV4Q4F4E9VE3A4Q11TSQKC` | Ironforge Trucker Hat | Fashion > Bags | Fashion > Accessories > Headwear | A trucker hat filed under bags. |

### 2b. Fashion > Shoes — 20 of 40 products wrong

| Product id | Title | Current category | Proposed category | Reason |
| --- | --- | --- | --- | --- |
| `prod_01M1GV4Q464XJN55QBSA5YACG0` | Strive Pro Mid-Cut Firm Ground Cleats | Fashion > Shoes > Boots > Chelsea Boots | Fashion > Shoes > Sport > Football | Firm-ground football cleats, not a Chelsea boot. |
| `prod_01M1GV4Q4A55X3PGNBVFYANZQP` | Cloudpeak Summit Mid Boots | Fashion > Shoes > Boots > Chelsea Boots | Fashion > Shoes > Boots > Winter Boots | Waterproof mid-cut hiking boot; a Chelsea boot is an elastic-gusset slip-on. (No `Hiking Boots` category exists.) |
| `prod_01M1GV4Q4AZJ2DBJSK1JDZB5AA` | Redwood Heritage Boot | Fashion > Shoes > Boots > Winter Boots | Fashion > Shoes > Boots > Work Boots | Wheat-nubuck heritage work boot, not a winter/snow boot. |
| `prod_01M1GV4Q47666QJSW7BTH91AHN` | Cloudpeak Ultra Mini Boot | Fashion > Shoes > Boots > Work Boots | Fashion > Shoes > Boots > Winter Boots | Sheepskin mini boot; its sibling `Cloudpeak Classic Mini Boot` is already in Winter Boots. |
| `prod_01M1GV4Q4AQXFKK3RK7SAQA5FG` | Harlow Moccasin Boot | Fashion > Shoes > Boots > Work Boots | Fashion > Shoes > Boots > Winter Boots | A moccasin boot is not a work boot. |
| `prod_01M1GV4Q42AJHFAE8GAT9MJKB8` | Cloudpeak Golden Sandal | Fashion > Shoes > Sandals > Clogs | Fashion > Shoes > Sandals | A sandal is not a clog; parent `Sandals` is the correct node. |
| `prod_01M1GV4Q41TTZ2DX967GYZZQCG` | Meridian Twin-Strap Sandal | Fashion > Shoes > Sandals > Flip Flops | Fashion > Shoes > Sandals | A twin-strap buckle sandal has no toe post, so it is not a flip flop. |
| `prod_01M1GV4Q42VDXFCM4Z8V0V01HC` | Meridian Wire Buckle Clog | Fashion > Shoes > Sandals > Flip Flops | Fashion > Shoes > Sandals > Clogs | The title says clog. |
| `prod_01M1GV4Q4302HRBDW99FT31YAZ` | Strive Mule Slides | Fashion > Shoes > Sandals > Flip Flops | Fashion > Shoes > Sandals > Slides | The title says slides. |
| `prod_01M1GV4Q45S0RKXDR0Y1NAXQB2` | Cloudpeak Disc Slipper | Fashion > Shoes > Sneakers > High Top | Fashion > Shoes | A house slipper, not a sneaker at all. **No suitable category exists** — a `Fashion > Shoes > Slippers` node would be needed. |
| `prod_01M1GV4Q44E2RAFTN18N5B48NS` | Vantage 204 Runner | Fashion > Shoes > Sneakers > High Top | Fashion > Shoes > Sneakers > Low Top | A low-profile runner, definitively not a high top. (Alternative: Shoes > Sport > Running.) |
| `prod_01M1GV4Q430BP4BBC7ZPF8VV8N` | Cityline Canvas High Top | Fashion > Shoes > Sneakers > Low Top | Fashion > Shoes > Sneakers > High Top | The title says High Top; it is filed in Low Top. |
| `prod_01M1GV4Q46TS2BEVDK23K3RZ6A` | Velocity Trail 1000 Runner | Fashion > Shoes > Sneakers > Low Top | Fashion > Shoes > Sport > Running | A trail running shoe, not a lifestyle low top. |
| `prod_01M1GV4Q4DRAY6BXD1BJGDGMJ7` | Stride Drift Runner | Fashion > Shoes > Sport > Basketball | Fashion > Shoes > Sport > Running | A runner filed under basketball. |
| `prod_01M1GV4Q4ETFMN8PRBABDN08XK` | Velocity Motion 32 Runner | Fashion > Shoes > Sport > Basketball | Fashion > Shoes > Sport > Running | A runner filed under basketball. |
| `prod_01M1GV4Q4BPQ7MB8W5753AK26R` | Strive Taekwondo Trainers | Fashion > Shoes > Sport > Basketball | Fashion > Shoes > Sport | Martial-arts trainers. **No martial-arts category exists**; parent `Sport` is the closest honest node. |
| `prod_01M1GV4Q4ET0T3D7QQPPAGJCQT` | Apex Cloud Runner 41 | Fashion > Shoes > Sport > Football | Fashion > Shoes > Sport > Running | A runner filed under football. |
| `prod_01M1GV4Q4D9EN45V0B8W9TS0W7` | Strive Taekwondo Ballet Trainers | Fashion > Shoes > Sport > Football | Fashion > Shoes > Sport | Martial-arts trainers filed under football. **No martial-arts category exists.** |
| `prod_01M1GV4Q4CT18TWCQ5ZH7E8ZQ5` | Strive League FG/MG Cleats | Fashion > Shoes > Sport > Running | Fashion > Shoes > Sport > Football | Firm-ground/multi-ground football cleats filed under running. |
| `prod_01M1GV4Q4BTWSR9YC64HGCAXRS` | Strive Talon Pro FG Cleats | Fashion > Shoes > Sport > Running | Fashion > Shoes > Sport > Football | Firm-ground football cleats filed under running. |

Net effect on the shoe leaves today: `Sport > Basketball` holds zero basketball shoes,
`Sandals > Flip Flops` holds zero flip flops, and `Boots > Chelsea Boots` holds zero Chelsea boots.

### 2c. Demo data on `Home & Living` that belongs in another department — 26

These are groceries, pet food and a supplement sitting on `Home & Living`. `Grocery & Food`,
`Pet Supplies` and `Health & Wellness` all exist today as top-level departments (ADR-003 keeps a
department whether or not anything is listed in it) and are currently empty.

| Product id | Title | Current category | Proposed category | Reason |
| --- | --- | --- | --- | --- |
| `prod_01MAPRHT30RBYSENCBCNZ1BFSS` | Apple | Home & Living | Grocery & Food | Fresh produce. |
| `prod_01MAPRHT31Q59XPH05WFB21RJS` | Beef Steak | Home & Living | Grocery & Food | Fresh meat. |
| `prod_01MAPRHT31B5E40RNGMGKRY9C9` | Chicken Meat | Home & Living | Grocery & Food | Fresh meat. |
| `prod_01MAPRHT31QJX9DVQ6E0F8C6TC` | Cooking Oil | Home & Living | Grocery & Food | Food ingredient, not homeware. |
| `prod_01MAPRHT32V2F5B3997YWJ8E8N` | Cucumber | Home & Living | Grocery & Food | Fresh produce. |
| `prod_01MAPRHT32KC0ZDQWYKCEFWKKS` | Eggs | Home & Living | Grocery & Food | Fresh food. |
| `prod_01MAPRHT32K5465AVSDFS1AQJN` | Fish Steak | Home & Living | Grocery & Food | Fresh seafood. |
| `prod_01MAPRHT33FQ2TVWNCNYYMFKKS` | Green Bell Pepper | Home & Living | Grocery & Food | Fresh produce. |
| `prod_01MAPRHT333BKM48NJ6MZKWM4Y` | Green Chili Pepper | Home & Living | Grocery & Food | Fresh produce. |
| `prod_01MAPRHT33QV9F0NTAZ37ANSQ7` | Honey Jar | Home & Living | Grocery & Food | Packaged food. |
| `prod_01MAPRHT338P4QBKMQ6P4BRX55` | Ice Cream | Home & Living | Grocery & Food | Frozen food. |
| `prod_01MAPRHT344NKP49KCYDVXNFEW` | Juice | Home & Living | Grocery & Food | Beverage. |
| `prod_01MAPRHT34YENCHBP6247CFKKV` | Kiwi | Home & Living | Grocery & Food | Fresh produce. |
| `prod_01MAPRHT34AG5WDNKCTRAYQ5YZ` | Lemon | Home & Living | Grocery & Food | Fresh produce. |
| `prod_01MAPRHT34YJC9FBZ5HR60GVJA` | Milk | Home & Living | Grocery & Food | Dairy. |
| `prod_01MAPRHT34T7EM622DGSQJWS54` | Mulberry | Home & Living | Grocery & Food | Fresh produce. |
| `prod_01MAPRHT35FG7MDW8MNE6JJNCF` | Nescafe Coffee | Home & Living | Grocery & Food | Packaged beverage. |
| `prod_01MAPRHT35DAWGWNC9RRWX8ZE0` | Potatoes | Home & Living | Grocery & Food | Fresh produce. |
| `prod_01MAPRHT35BADZRHEBD7QF92W6` | Red Onions | Home & Living | Grocery & Food | Fresh produce. |
| `prod_01MAPRHT363QPYM6Q47T1FYKMR` | Rice | Home & Living | Grocery & Food | Staple food. |
| `prod_01MAPRHT36ST4MJS0B0CD4YK52` | Soft Drinks | Home & Living | Grocery & Food | Beverages. |
| `prod_01MAPRHT36T1GXB59A49S52FF0` | Strawberry | Home & Living | Grocery & Food | Fresh produce. |
| `prod_01MAPRHT37T9YDJ4KHX048XYS9` | Water | Home & Living | Grocery & Food | Bottled beverage. |
| `prod_01MAPRHT31JY6QNA2YP1SHGMB4` | Cat Food | Home & Living | Pet Supplies | Pet food. |
| `prod_01MAPRHT32ARFZ9ASAABZK695Z` | Dog Food | Home & Living | Pet Supplies | Pet food. |
| `prod_01MAPRHT35Q2NPKY1322JA511T` | Protein Powder | Home & Living | Health & Wellness | Dietary supplement. (Alternative: Grocery & Food.) |

### 2d. Demo data mis-filed under `Fashion > Women's Fashion` — 10

Every one of these also holds a link on the `Fashion` root, which is left alone. Only the
`Women's Fashion` link is wrong. `Fashion > Men's Fashion` and `Fashion > Shoes` both exist today.

| Product id | Title | Current category | Proposed category | Reason |
| --- | --- | --- | --- | --- |
| `prod_01MAPRHT3GVR2MV2VJ8XG5WK0T` | Blue & Black Check Shirt | Fashion > Women's Fashion | Fashion > Men's Fashion | Description calls it "a stylish and comfortable men's shirt". |
| `prod_01MAPRHT3GQJNQC3Z8R37XRCRM` | Gigabyte Aorus Men Tshirt | Fashion > Women's Fashion | Fashion > Men's Fashion | Menswear by title. |
| `prod_01MAPRHT3HYDRVSC3K8QYX06RZ` | Man Plaid Shirt | Fashion > Women's Fashion | Fashion > Men's Fashion | Description: "a timeless and versatile men's shirt". |
| `prod_01MAPRHT3H0MR5KK2N94TXX0W5` | Man Short Sleeve Shirt | Fashion > Women's Fashion | Fashion > Men's Fashion | Menswear by title. |
| `prod_01MAPRHT3H46BZ24CW9Z6FA48Y` | Men Check Shirt | Fashion > Women's Fashion | Fashion > Men's Fashion | Menswear by title. |
| `prod_01MAPRHT3H2ZTD0F0GTTT2JF99` | Nike Air Jordan 1 Red And Black | Fashion > Women's Fashion | Fashion > Shoes > Sneakers > High Top | A unisex basketball sneaker, not womenswear. |
| `prod_01MAPRHT3JVNDZYHBWS2BVBQX8` | Nike Baseball Cleats | Fashion > Women's Fashion | Fashion > Shoes > Sport | Athletic cleats, not womenswear. **No `Baseball` category exists** under Sport. |
| `prod_01MAPRHT3JVQVQA9F3XGHK57VH` | Puma Future Rider Trainers | Fashion > Women's Fashion | Fashion > Shoes > Sneakers > Retro | Description calls them "retro style" trainers; unisex, not womenswear. |
| `prod_01MAPRHT3JFJEEBN45B3PRSB1R` | Sports Sneakers Off White & Red | Fashion > Women's Fashion | Fashion > Shoes > Sneakers | Unisex sports sneakers, not womenswear. |
| `prod_01MAPRHT3J2EZ9M75ZV3MSNFJ6` | Sports Sneakers Off White Red | Fashion > Women's Fashion | Fashion > Shoes > Sneakers | Duplicate variant of the row above; same reason. |

---

## 3. Uncertain — needs an owner or merchandiser call (11)

| Product id | Title | Current category | Proposed category | Reason | Why I am unsure |
| --- | --- | --- | --- | --- | --- |
| `prod_01M1GV4Q481HHFYHKQB272S208` | Cloudpeak Chukka II Boot | Fashion > Shoes > Boots > Chelsea Boots | Fashion > Shoes > Boots | A chukka is an ankle lace-up, not an elastic-gusset Chelsea. | No `Chukka` category exists, and retailers often shelve chukkas with Chelseas. |
| `prod_01M1GV4Q49RKPQX7EN6T9EPZVP` | Cloudpeak Button Boots | Fashion > Shoes > Boots > Chelsea Boots | Fashion > Shoes > Boots > Winter Boots | Sheepskin button boot, same family as the other Cloudpeak boots in Winter Boots. | "Button boot" is a silhouette, not a season; cannot confirm sheepskin from the data. |
| `prod_01M1GV4Q49GHTJP775TMBZJ4RJ` | Tundra Tall Waterproof Boots | Fashion > Shoes > Boots > Work Boots | Fashion > Shoes > Boots > Winter Boots | Tall waterproof boots read as winter/rain boots. | Waterproof work boots are a real product class; current placement may be deliberate. |
| `prod_01M1GV4Q43D7SESNRAHHRYNWTP` | Cloudpeak Starlet Sandal | Fashion > Shoes > Sandals > Slides | Fashion > Shoes > Sandals | A strappy sandal rather than a backless slide. | A slide is a kind of sandal; depends on whether `Slides` means "backless" strictly. |
| `prod_01M1GV4Q40XR5MEW9KJ2EXS17C` | Meridian Twin-Strap Buckle Sandal | Fashion > Shoes > Sandals > Slides | Fashion > Shoes > Sandals | Buckled two-strap sandal. | Twin-strap footbed sandals are backless and are commonly merchandised as slides. |
| `prod_01MAPRHT3ZK0FEJJV4307NHQWP` | Marni Red & Black Suit | Fashion > Women's Fashion | Fashion > Men's Fashion | "Suit ensemble" with no gender stated. | Neither title nor description names a gender; could legitimately stay. |
| `prod_01MAPRHT3ZYBSZKNQVADZK8XSS` | Calvin Klein Heel Shoes | Fashion > Women's Fashion | Fashion > Shoes | Footwear that never appears in shoe browsing or shoe recommendations. | Women's heels are defensibly womenswear; ideally dual-filed rather than moved. |
| `prod_01MAPRHT3ZQ8PQS9AG73K8ER31` | Golden Shoes Woman | Fashion > Women's Fashion | Fashion > Shoes | Same: women's footwear outside the Shoes tree. | Same as above. |
| `prod_01MAPRHT40NQRY4600S64XJF77` | Red Shoes | Fashion > Women's Fashion | Fashion > Shoes | Same: footwear outside the Shoes tree. | Title and description never say the shoe type or gender. |
| `prod_01MAPRHT40NMR78NYWMHEDQ0CV` | Pampi Shoes | Fashion > Women's Fashion | Fashion > Shoes | Same: footwear outside the Shoes tree. | "Versatile design … casual occasions" — type and gender both unstated. |
| `prod_01MAPRHT3ZQNGA10077GSYKRJP` | Black & Brown Slipper | Fashion > Women's Fashion | Fashion > Shoes | A slipper is footwear, not an apparel item. | **No `Slippers` category exists**, and the same gap blocks `Cloudpeak Disc Slipper` in §2b. |

Recommendation for the five womenswear-footwear rows: rather than moving them, **add** a
`Fashion > Shoes` link and keep `Women's Fashion`. A product may hold several category links, and
that is the only way the Shoes department stops looking half-empty without losing womenswear browse.

---

## 4. Coarse but not wrong — 79 demo products, no change proposed

These are correctly in their department and are **not** counted as mis-filed. Flagging them would
bury the 65 real problems in noise. They are listed here as counts only.

- **`Electronics` — 38 products, all correct.** Not one electronics demo product is in the wrong
  department. However, `Electronics > Computers` and `Electronics > Phones & Tablets` both exist
  and are **empty**: 5 laptops (MacBook Pro 14, Asus Zenbook Pro, Huawei Matebook X Pro, Lenovo
  Yoga 920, Dell XPS 13) and 20 phones/tablets (iPhone 5s/6/X/13 Pro, iPad Mini, Galaxy
  S7/S8/S10, Galaxy Tab ×2, Oppo ×3, Realme ×3, Vivo ×3) would sit one level deeper. That is a
  precision improvement, not a correction.
- **`Home & Living` — 41 of 67 correct** (the other 26 are in §2c). Furniture, cookware, utensils,
  tableware, decor, lighting and bathroom items all belong here. `Home & Living > Appliances`
  exists and is **empty**: Microwave Oven, Electric Stove, Boxed Blender and Hand Blender would
  belong there. Again a precision improvement.
- **`Fashion > Women's Fashion` — 9 correct and specific**: Black Women's Gown, Blue Frock,
  Corset Leather With Skirt, Corset With Black Skirt, Dress Pea, Girl Summer Dress, Gray Dress,
  Short Frock, Tartan Dress.

Note on the double links: all 25 demo fashion products hold a link to both `Fashion` and
`Fashion > Women's Fashion`. The root link is redundant (the parent already rolls up its subtree
per ADR-003) but it is not wrong, and removing it is not proposed here.

### Gaps in the taxonomy this scan exposed

Three products cannot be filed correctly with the tree as it stands:

1. **No `Fashion > Shoes > Slippers`** — blocks `Cloudpeak Disc Slipper` and
   `Black & Brown Slipper`.
2. **No martial-arts node under `Fashion > Shoes > Sport`** — blocks both Strive Taekwondo
   products; they can only go to the `Sport` parent.
3. **No `Baseball` node under `Fashion > Shoes > Sport`** — blocks `Nike Baseball Cleats`.

ADR-003 is marked FROZEN ("do not modify the department tree unless a real catalogue or import
case proves a structural flaw"). These three are catalogue cases, so they are raised here for the
owner rather than acted on.

---

## 5. Closing note

**No row was changed.** This scan was read-only: only `SELECT` statements were issued against the
database, and no product, category or product–category link was created, updated or deleted.

This list exists for the owner to review and approve. Once approved, every change must be applied
through the **admin UI** (or the admin API, the path ADR-003 itself used via
`ops/acceptance/apply-department-taxonomy.py`) so that Medusa maintains the materialized category
paths, emits the right events and leaves an audit trail. **Direct SQL edits to
`product_category_product` are not an acceptable path for any of these moves.**

---

## 6. SQL used (re-runnable, read-only)

Connection:

```
PGPASSWORD="$(cat ~/.mercur_dbpass)" psql -h localhost -U mercur -d mercur
```

**Published product count:**

```sql
SELECT count(*) FROM product WHERE status = 'published' AND deleted_at IS NULL;
```

**Full category tree with materialized paths:**

```sql
WITH RECURSIVE t AS (
  SELECT id, name, parent_category_id, name::text AS path, 0 AS depth
  FROM product_category
  WHERE parent_category_id IS NULL AND deleted_at IS NULL
  UNION ALL
  SELECT c.id, c.name, c.parent_category_id, t.path || ' > ' || c.name, t.depth + 1
  FROM product_category c
  JOIN t ON c.parent_category_id = t.id
  WHERE c.deleted_at IS NULL
)
SELECT id, path FROM t ORDER BY path;
```

**Every published product with every category path it is filed under (the 205 links):**

```sql
WITH RECURSIVE t AS (
  SELECT id, name, parent_category_id, name::text AS path
  FROM product_category
  WHERE parent_category_id IS NULL AND deleted_at IS NULL
  UNION ALL
  SELECT c.id, c.name, c.parent_category_id, t.path || ' > ' || c.name
  FROM product_category c
  JOIN t ON c.parent_category_id = t.id
  WHERE c.deleted_at IS NULL
)
SELECT p.id,
       coalesce(p.metadata->>'is_demo', '') AS is_demo,
       p.title,
       t.path
FROM product p
JOIN product_category_product pcp ON pcp.product_id = p.id
JOIN t ON t.id = pcp.product_category_id
WHERE p.status = 'published' AND p.deleted_at IS NULL
ORDER BY t.path, p.title;
```

**Descriptions, used wherever the title was ambiguous:**

```sql
SELECT p.id,
       p.title,
       left(regexp_replace(coalesce(p.description, ''), E'[\n\r]+', ' ', 'g'), 300)
FROM product p
WHERE p.status = 'published' AND p.deleted_at IS NULL
ORDER BY p.title;
```

**Re-check after any approved change — how many products sit under each leaf:**

```sql
WITH RECURSIVE t AS (
  SELECT id, name, parent_category_id, name::text AS path
  FROM product_category
  WHERE parent_category_id IS NULL AND deleted_at IS NULL
  UNION ALL
  SELECT c.id, c.name, c.parent_category_id, t.path || ' > ' || c.name
  FROM product_category c
  JOIN t ON c.parent_category_id = t.id
  WHERE c.deleted_at IS NULL
)
SELECT t.path, count(p.id) AS products
FROM t
LEFT JOIN product_category_product pcp ON pcp.product_category_id = t.id
LEFT JOIN product p
       ON p.id = pcp.product_id AND p.status = 'published' AND p.deleted_at IS NULL
GROUP BY t.path
ORDER BY t.path;
```
