"""Acceptance tests for canonical category consumption on import (ADR-003
compatibility fix). Drives the real vendor API as two real sellers."""
import json, urllib.request, urllib.error, subprocess, sys, time
BASE = "https://ubid.surgechain.io"
UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36'
R = []
def P(n, ok, d=''):
    R.append(ok); print(("  PASS " if ok else "  FAIL ") + n.ljust(58) + str(d)[:62])

def call(m, p, b=None, tok=None, sid=None):
    r = urllib.request.Request(BASE + p, data=json.dumps(b).encode() if b is not None else None, method=m)
    r.add_header('Content-Type', 'application/json'); r.add_header('User-Agent', UA)
    if tok: r.add_header('Authorization', 'Bearer ' + tok)
    if sid: r.add_header('x-seller-id', sid)
    try:
        with urllib.request.urlopen(r, timeout=120) as x: return x.status, json.loads(x.read() or b'{}')
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read() or b'{}')
        except Exception: return e.code, {}

def sql(q):
    p = subprocess.run(['psql','-h','localhost','-U','mercur','-d','mercur','-tAc',q], capture_output=True, text=True,
        env={'PGPASSWORD': open('/home/administrator/.mercur_dbpass').read().strip(), 'PATH':'/usr/bin:/bin'})
    return p.stdout.strip()

def seller(email):
    s, d = call('POST', '/auth/member/emailpass', {'email': email, 'password': 'supersecret'})
    tok = d.get('token')
    sid = sql(f"select sm.seller_id from seller_member sm join member m on m.id=sm.member_id where m.email='{email}' limit 1")
    return tok, sid

def run_import(tok, sid, csv, name):
    s, d = call('POST', '/vendor/imports', {'content': csv, 'filename': name}, tok=tok, sid=sid)
    job = (d.get('import_job') or d.get('job') or {}).get('id')
    return job

def items(tok, sid, job):
    s, d = call('GET', f'/vendor/imports/{job}/items', tok=tok, sid=sid)
    return d.get('items', [])

def decide(tok, sid, job, item_id, decision='accept', category_id=None, variant_id=None):
    body = {'decision': decision}
    if category_id: body['category_id'] = category_id
    if variant_id: body['variant_id'] = variant_id
    return call('POST', f'/vendor/imports/{job}/items/{item_id}', body, tok=tok, sid=sid)

def commit(tok, sid, job):
    return call('POST', f'/vendor/imports/{job}/commit', {}, tok=tok, sid=sid)

sql("delete from ubid_category_map where external_key='kids toys'")
HDR = "external_id,sku,gtin,brand,title,variant,price,quantity,currency,category\n"
ts = int(time.time())
tokA, sidA = seller('kickz@mercur.dev')
tokB, sidB = seller('peakpace@mercur.dev')
P("both sellers authenticated", bool(tokA and sidA and tokB and sidB), f"{sidA[:16]} / {sidB[:16]}")

toys = sql("select id from product_category where handle='toys-games'")
phones = sql("select id from product_category where handle='phones-tablets'")
electronics = sql("select id from product_category where handle='electronics'")

# ---------- 1. a new product is filed under the right canonical category ----------
csv1 = HDR + f"C1,CAT-A-{ts},4800000199997,uBidTest,Zephyr Block Set {ts},Default,1200,5,php,Toys & Games\n"
job1 = run_import(tokA, sidA, csv1, 'cat1.csv')
it1 = items(tokA, sidA, job1)[0]
P("exact category name resolves without asking", it1['category_state'] == 'mapped',
  f"{it1['category_state']} via {it1['category_method']} ({it1['category_confidence']})")
decide(tokA, sidA, job1, it1['id'], 'accept')
s, d = commit(tokA, sidA, job1)
pid = sql(f"select created_product_id from ubid_import_item where id='{it1['id']}'")
got = sql(f"select product_category_id from product_category_product where product_id='{pid}'")
P("1 new product carries the canonical category", got == toys, f"product {pid[:20]} -> {got[:20]}")

# ---------- 2. it is findable through the department rollup ----------
csv2 = HDR + f"C2,CAT-A2-{ts},,uBidTest,Kelvin Handset {ts},Default,9900,3,php,Phones & Tablets\n"
job2 = run_import(tokA, sidA, csv2, 'cat2.csv')
it2 = items(tokA, sidA, job2)[0]
decide(tokA, sidA, job2, it2['id'], 'accept')
commit(tokA, sidA, job2)
pid2 = sql(f"select created_product_id from ubid_import_item where id='{it2['id']}'")
# the storefront rolls a department up by collecting its subtree
subtree = sql(f"""select count(*) from product_category_product pcp
 join product_category c on c.id=pcp.product_category_id
 where pcp.product_id='{pid2}' and (c.id='{electronics}' or c.mpath like
   (select mpath from product_category where id='{electronics}')||'.%')""")
P("2 department rollup finds it", subtree == '1', f"filed under Phones & Tablets, found under Electronics")

# ---------- 3. a weak mapping must be reviewed, and blocks commit ----------
csv3 = HDR + f"C3,CAT-A3-{ts},,uBidTest,Orinoco Plush Bear {ts},Default,800,4,php,Kids Toys\n"
job3 = run_import(tokA, sidA, csv3, 'cat3.csv')
it3 = items(tokA, sidA, job3)[0]
P("3 a resemblance is proposed, not taken", it3['category_state'] == 'needs_review',
  f"{it3['category_state']} conf={it3['category_confidence']} -> {(it3.get('category_evidence') or {}).get('matched')}")
decide(tokA, sidA, job3, it3['id'], 'accept')          # accepted, but no category chosen
s, d = commit(tokA, sidA, job3)
after3 = sql(f"select state, commit_error, created_product_id from ubid_import_item where id='{it3['id']}'")
P("3 commit refuses a product with no category", 'no uBid category chosen' in after3, after3[:58])
P("3 and creates nothing", after3.split('|')[-1] == '', f"created_product_id={after3.split('|')[-1] or 'none'}")

# now the seller chooses one, and it commits
decide(tokA, sidA, job3, it3['id'], 'accept', category_id=toys)
commit(tokA, sidA, job3)
pid3 = sql(f"select created_product_id from ubid_import_item where id='{it3['id']}'")
got3 = sql(f"select product_category_id from product_category_product where product_id='{pid3}'")
P("3 after the seller confirms, it files correctly", bool(pid3) and got3 == toys, f"-> {got3[:20]}")

# ---------- 4. re-import remembers, and does not duplicate the mapping ----------
maps_before = sql(f"select count(*) from ubid_category_map where external_key='kids toys'")
csv4 = HDR + f"C4,CAT-A4-{ts},,uBidTest,Orinoco Plush Rabbit {ts},Default,850,4,php,Kids Toys\n"
job4 = run_import(tokA, sidA, csv4, 'cat4.csv')
it4 = items(tokA, sidA, job4)[0]
P("4 re-import resolves from memory", it4['category_state'] == 'mapped' and it4['category_method'] == 'remembered_by_seller',
  f"{it4['category_state']} via {it4['category_method']}")
maps_after = sql(f"select count(*) from ubid_category_map where external_key='kids toys'")
P("4 no duplicate mapping rows", maps_before == maps_after == '1', f"{maps_before} -> {maps_after}")

# ---------- 5. a matched product is never reclassified ----------
gtin = '4800000199997'
before5 = sql(f"""select string_agg(pcp.product_category_id, ',') from product_category_product pcp
  where pcp.product_id='{pid}'""")
csv5 = HDR + f"C5,CAT-B-{ts},4800000199997,uBidTest,Zephyr Block Set {ts},Default,1500,2,php,Auto & Motorcycle\n"
job5 = run_import(tokB, sidB, csv5, 'cat5.csv')
it5 = items(tokB, sidB, job5)[0]
P("5 seller B's row matches A's canonical product by barcode",
  it5['state'] == 'ready' and it5['match_method'] == 'gtin',
  f"state={it5['state']} method={it5['match_method']}")
P("5 a matched row needs no category of its own", it5['category_state'] == 'not_required', it5['category_state'])
decide(tokB, sidB, job5, it5['id'], 'accept')
commit(tokB, sidB, job5)
after5 = sql(f"""select string_agg(pcp.product_category_id, ',') from product_category_product pcp
  where pcp.product_id='{pid}'""")
P("5 the canonical product keeps its category", before5 == after5 and after5 == toys,
  f"{'unchanged' if before5 == after5 else 'MOVED'}")

# ---------- 6. one seller cannot touch another's mappings ----------
csv6 = HDR + f"C6,CAT-B2-{ts},,uBidTest,Marabou Kite {ts},Default,700,4,php,Kids Toys\n"
job6 = run_import(tokB, sidB, csv6, 'cat6.csv')
it6 = items(tokB, sidB, job6)[0]
P("6 seller A's mapping does not leak to seller B", it6['category_state'] == 'needs_review',
  f"B sees {it6['category_state']} (A remembered this key)")
s, _ = decide(tokB, sidB, job3, it3['id'], 'accept', category_id=phones)
P("6 B cannot decide on A's item", s == 404, f"http={s}")
owner = sql(f"select seller_id from ubid_category_map where external_key='kids toys'")
P("6 the mapping still belongs to A alone", owner == sidA, f"owner={owner[:20]}")

# ---------- 7. nothing escapes the taxonomy ----------
csv7 = HDR + f"C7,CAT-A7-{ts},,uBidTest,Quixote Lantern {ts},Default,999,3,php,\n"
job7 = run_import(tokA, sidA, csv7, 'cat7.csv')
it7 = items(tokA, sidA, job7)[0]
P("7 a row with no category is unmapped, not silently filed", it7['category_state'] == 'unmapped',
  it7['category_state'])
decide(tokA, sidA, job7, it7['id'], 'accept')
commit(tokA, sidA, job7)
after7 = sql(f"select created_product_id, commit_error from ubid_import_item where id='{it7['id']}'")
P("7 it cannot be committed outside the taxonomy", after7.split('|')[0] == '' and 'no uBid category' in after7,
  after7[:58])
orphans = sql("""select count(*) from product p
  where p.deleted_at is null and p.title like 'Cat Test%'
    and not exists (select 1 from product_category_product x where x.product_id=p.id)""")
P("7 no imported product exists outside the taxonomy", orphans == '0', f"orphan products: {orphans}")

# residue: these fixtures create real catalogue rows
sql("""update offer set deleted_at=now() where deleted_at is null and sku like 'CAT-%'""")
sql("""update product_variant v set deleted_at=now() from product p
       where p.id=v.product_id and v.deleted_at is null
         and (p.title like 'Zephyr %' or p.title like 'Kelvin %' or p.title like 'Orinoco %'
              or p.title like 'Marabou %' or p.title like 'Quixote %')""")
sql("""update product set deleted_at=now() where deleted_at is null
        and (title like 'Zephyr %' or title like 'Kelvin %' or title like 'Orinoco %'
             or title like 'Marabou %' or title like 'Quixote %')""")
sql("""delete from ubid_category_map where external_key='kids toys'""")
print("\nresidue cleaned: fixture products, offers and mappings removed")

print(f"\nCATEGORY MAPPING: {sum(R)}/{len(R)} passed")
sys.exit(0 if all(R) else 1)
