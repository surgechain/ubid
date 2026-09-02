"""Create uBid's canonical department taxonomy and file the seeded catalogue
beneath it. Nothing is deleted and no product/category link is touched — the
seeded categories are re-parented, which moves them in the tree while keeping
every product exactly where it was."""
import json, urllib.request, urllib.error, subprocess, sys
BASE = "https://ubid.surgechain.io"
UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36'

def call(m, p, b=None, tok=None):
    r = urllib.request.Request(BASE + p, data=json.dumps(b).encode() if b is not None else None, method=m)
    r.add_header('Content-Type', 'application/json'); r.add_header('User-Agent', UA)
    if tok: r.add_header('Authorization', 'Bearer ' + tok)
    try:
        with urllib.request.urlopen(r, timeout=90) as x: return x.status, json.loads(x.read() or b'{}')
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read() or b'{}')
        except Exception: return e.code, {}

def sql(q):
    p = subprocess.run(['psql', '-h', 'localhost', '-U', 'mercur', '-d', 'mercur', '-tAc', q],
        capture_output=True, text=True,
        env={'PGPASSWORD': open('/home/administrator/.mercur_dbpass').read().strip(), 'PATH': '/usr/bin:/bin'})
    return p.stdout.strip()

kv = dict(l.split('=', 1) for l in open('/home/administrator/.mercur_admin').read().split() if '=' in l)
s, d = call('POST', '/auth/user/emailpass', {'email': kv['ADMIN_EMAIL'], 'password': kv['ADMIN_PASSWORD']})
tok = d.get('token')
if not tok: sys.exit("admin auth failed: %s" % s)

before = sql("select count(*) from product_category_product")
print(f"product/category links before: {before}")

# ---- the canonical departments, in homepage order -------------------------
DEPARTMENTS = [
    ("Electronics", "electronics"),
    ("Home & Living", "home-living"),
    ("Fashion", "fashion"),
    ("Beauty & Personal Care", "beauty-personal-care"),
    ("Toys & Games", "toys-games"),
    ("Grocery & Food", "grocery-food"),
    ("Auto & Motorcycle", "auto-motorcycle"),
    ("Sports & Outdoors", "sports-outdoors"),
    ("Jewelry & Watches", "jewelry-watches"),
    ("Tools & Home Improvement", "tools-home-improvement"),
    ("Health & Wellness", "health-wellness"),
    ("Baby & Kids", "baby-kids"),
    ("Pet Supplies", "pet-supplies"),
]
# second level that uBid defines itself (the rest comes from the seeded tree)
CHILDREN = [
    ("Phones & Tablets", "phones-tablets", "electronics", 0),
    ("Computers", "computers", "electronics", 1),
    ("Appliances", "appliances", "home-living", 0),
    ("Men's Fashion", "mens-fashion", "fashion", 0),
    ("Women's Fashion", "womens-fashion", "fashion", 1),
    ("Shoes", "shoes", "fashion", 2),
]

existing = {}
s, d = call('GET', '/admin/product-categories?limit=200&fields=id,name,handle,parent_category_id,rank', tok=tok)
for c in d.get('product_categories', []): existing[c['handle']] = c['id']

def ensure(name, handle, parent_handle=None, rank=0):
    if handle in existing: return existing[handle]
    body = {'name': name, 'handle': handle, 'is_active': True, 'is_internal': False, 'rank': rank}
    if parent_handle: body['parent_category_id'] = existing[parent_handle]
    st, dd = call('POST', '/admin/product-categories', body, tok=tok)
    cid = (dd.get('product_category') or {}).get('id')
    if not cid: print(f"  ! create {handle} -> {st} {str(dd)[:110]}"); return None
    existing[handle] = cid
    return cid

print("\ncreating departments")
for i, (name, handle) in enumerate(DEPARTMENTS):
    ensure(name, handle, None, i)
print("creating sub-departments")
for name, handle, parent, rank in CHILDREN:
    ensure(name, handle, parent, rank)

# ---- file the seeded catalogue underneath ---------------------------------
# Sport here is the seeded athletic-footwear group (football, running,
# basketball), so it belongs under Shoes rather than Sports & Outdoors.
MAPPING = [
    ("sneakers", "shoes", 0),
    ("sandals", "shoes", 1),
    ("boots", "shoes", 2),
    ("sport", "shoes", 3),
    ("bags", "fashion", 3),
    ("accessories", "fashion", 4),
]
print("\nfiling seeded categories under the new tree")
for handle, parent, rank in MAPPING:
    cid = existing.get(handle)
    if not cid: print(f"  ! {handle} not found"); continue
    st, dd = call('POST', f'/admin/product-categories/{cid}',
                  {'parent_category_id': existing[parent], 'rank': rank}, tok=tok)
    print(f"  {handle:12} -> {parent:9} http={st}")

after = sql("select count(*) from product_category_product")
print(f"\nproduct/category links after: {after}  ({'UNCHANGED' if before == after else 'CHANGED — investigate'})")
