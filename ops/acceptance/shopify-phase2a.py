"""
Phase 2A acceptance — Shopify connector.

Drives the real vendor API as two real sellers against the Shopify test double.
Every assertion is read back from the database or the API, never from the thing
under test reporting on itself.
"""
import json, urllib.request, urllib.error, subprocess, time, hashlib, os, sys

BASE = "https://ubid.surgechain.io"
SIM  = "http://127.0.0.1:9911"
UA   = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36'
ENV  = dict(l.split("=", 1) for l in open("/home/administrator/mercur/apps/api/.env")
            if "=" in l and not l.startswith("#"))
SUFFIX = ENV.get("SHOPIFY_TEST_SHOP_SUFFIX", ".ubid-test.local").strip()

R = []
def P(n, ok, d=''):
    R.append(bool(ok)); print(("  PASS " if ok else "  FAIL ") + n.ljust(56) + str(d)[:64]); sys.stdout.flush()

def call(m, p, b=None, tok=None, sid=None, base=BASE):
    r = urllib.request.Request(base + p, data=json.dumps(b).encode() if b is not None else None, method=m)
    r.add_header('Content-Type', 'application/json'); r.add_header('User-Agent', UA)
    if tok: r.add_header('Authorization', 'Bearer ' + tok)
    if sid: r.add_header('x-seller-id', sid)
    try:
        with urllib.request.urlopen(r, timeout=180) as x: return x.status, json.loads(x.read() or b'{}')
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read() or b'{}')
        except Exception: return e.code, {}
    except Exception as e:
        return 0, {"err": str(e)}

def ctl(op, body=None):
    return call('POST', '/_control/' + op, body if body is not None else {}, base=SIM)

def sql(q):
    p = subprocess.run(['psql','-h','localhost','-U','mercur','-d','mercur','-tAc',q],
        capture_output=True, text=True,
        env={'PGPASSWORD': open('/home/administrator/.mercur_dbpass').read().strip(), 'PATH':'/usr/bin:/bin'})
    # A failed query must never look like an empty result: that is how an
    # assertion against a column that does not exist quietly "passes".
    if p.returncode != 0:
        raise AssertionError('SQL FAILED: %s :: %s' % (p.stderr.strip().splitlines()[0:1], q[:160]))
    return p.stdout.strip()

def seller(email):
    s, d = call('POST', '/auth/member/emailpass', {'email': email, 'password': 'supersecret'})
    tok = d.get('token')
    sid = sql(f"select sm.seller_id from seller_member sm join member m on m.id=sm.member_id where m.email='{email}' limit 1")
    return tok, sid

def wait_until(fn, timeout=45, every=1.5):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        last = fn()
        if last: return last
        time.sleep(every)
    return last

def ean13(prefix12):
    s = sum(int(c) * (3 if i % 2 else 1) for i, c in enumerate(prefix12))
    return prefix12 + str((10 - s % 10) % 10)

# ---------------------------------------------------------------- fixtures
ts   = int(time.time())
BAR  = ean13(f"480{ts % 1000000000:09d}")
SHOP_A = f"kickzshop{ts}{SUFFIX}"
SHOP_B = f"peakshop{ts}{SUFFIX}"
SHOP_C = f"usdshop{ts}{SUFFIX}"

PID_A, VID_A, IID_A = 9000 + (ts % 1000), 9500 + (ts % 1000), 9800 + (ts % 1000)
PID_B, VID_B, IID_B = PID_A + 1, VID_A + 1, IID_A + 1
PID_C, VID_C, IID_C = PID_A + 2, VID_A + 2, IID_A + 2

print("PHASE 2A ACCEPTANCE — Shopify connector\n")

tokA, sidA = seller('kickz@mercur.dev')
tokB, sidB = seller('peakpace@mercur.dev')
P("sellers authenticated", bool(tokA and sidA and tokB and sidB), f"{sidA[:14]} / {sidB[:14]}")

ctl('reset')
ctl('shop', {'domain': SHOP_A, 'currency': 'PHP', 'name': 'Kickz Shopify'})
ctl('shop', {'domain': SHOP_B, 'currency': 'PHP', 'name': 'PeakPace Shopify'})
ctl('shop', {'domain': SHOP_C, 'currency': 'USD', 'name': 'USD Store'})

ctl('product', {'domain': SHOP_A, 'id': PID_A, 'title': f'Kestrel Trail Runner {ts}',
    'vendor': 'uBidTest', 'category': 'Sports & Outdoors',
    'variants': [{'id': VID_A, 'title': 'EU 42', 'sku': f'SHOPA-{ts}', 'barcode': BAR,
                  'price': '1250.00', 'inventoryQuantity': 7, 'inventoryItemId': IID_A}]})
ctl('product', {'domain': SHOP_B, 'id': PID_B, 'title': f'Kestrel Trail Runner {ts}',
    'vendor': 'uBidTest', 'category': 'Sports & Outdoors',
    'variants': [{'id': VID_B, 'title': 'EU 42', 'sku': f'SHOPB-{ts}', 'barcode': BAR,
                  'price': '1490.00', 'inventoryQuantity': 4, 'inventoryItemId': IID_B}]})
ctl('product', {'domain': SHOP_C, 'id': PID_C, 'title': f'Dollar Widget {ts}',
    'vendor': 'uBidTest', 'category': 'Sports & Outdoors',
    'variants': [{'id': VID_C, 'title': 'One', 'sku': f'SHOPC-{ts}', 'barcode': ean13(f"481{ts % 1000000000:09d}"),
                  'price': '19.99', 'inventoryQuantity': 5, 'inventoryItemId': IID_C}]})

GID_P_A, GID_V_A, GID_I_A = f"gid://shopify/Product/{PID_A}", f"gid://shopify/ProductVariant/{VID_A}", f"gid://shopify/InventoryItem/{IID_A}"
GID_P_B, GID_V_B = f"gid://shopify/Product/{PID_B}", f"gid://shopify/ProductVariant/{VID_B}"

# ---------------------------------------------------------------- 1. connect
def connect(tok, sid, shop):
    s, d = call('POST', '/vendor/shopify/connect', {'shop': shop}, tok=tok, sid=sid)
    if s != 201: return None, (s, d)
    try:
        req = urllib.request.Request(d['authorize_url'], method='GET')
        req.add_header('User-Agent', UA)
        with urllib.request.urlopen(req, timeout=60) as x: x.read()
    except Exception as e:
        return None, ('redirect', str(e))
    src = sql(f"select id from ubid_import_source where seller_id='{sid}' and external_ref='{shop}' and deleted_at is null")
    return (src or None), (s, d)

srcA, infoA = connect(tokA, sidA, SHOP_A)
P("1 seller A connected Shopify via OAuth", bool(srcA), f"source {str(srcA)[:24]}")
srcB, infoB = connect(tokB, sidB, SHOP_B)
P("1 seller B connected Shopify via OAuth", bool(srcB), f"source {str(srcB)[:24]}")

# token never leaves the server
s, d = call('GET', f'/vendor/shopify/sources/{srcA}', tok=tokA, sid=sidA)
body = json.dumps(d)
tokleak = ('shpat_' in body)
ct = sql(f"select ciphertext from ubid_secret where seller_id='{sidA}' and kind='shopify_access_token' and deleted_at is null limit 1")
P("2 token is encrypted at rest, never returned", (not tokleak) and bool(ct) and 'shpat_' not in ct,
  f"api_leak={tokleak} ciphertext={bool(ct)}")

# B's credential id, captured while the connection is live: app/uninstalled
# (test 15) already erases the token, so reading it at test 20 would find
# nothing and the erasure assertion would pass without ever proving anything.
secB_ref0 = sql(f"select coalesce(credentials_ref,'') from ubid_import_source where id='{srcB}'")
assert secB_ref0, "fixture broken: B has no stored credential to erase"

# ---------------------------------------------------------------- 2. import
def do_import(tok, sid, src):
    s, d = call('POST', f'/vendor/shopify/sources/{src}/import', {}, tok=tok, sid=sid)
    job = (d.get('import_job') or {}).get('id')
    return s, d, job

def review_and_commit(tok, sid, job):
    s, d = call('GET', f'/vendor/imports/{job}/items', tok=tok, sid=sid)
    its = d.get('items', [])
    for it in its:
        body = {'decision': 'accept'}
        if it.get('category_state') == 'needs_review':
            body['category_id'] = sql("select id from product_category where handle='sports-outdoors'")
        call('POST', f'/vendor/imports/{job}/items/{it["id"]}', body, tok=tok, sid=sid)
    return call('POST', f'/vendor/imports/{job}/commit', {}, tok=tok, sid=sid), its

sA, dA, jobA = do_import(tokA, sidA, srcA)
P("3 A: Shopify catalogue acquired into the shared pipeline", bool(jobA) and sA == 201,
  f"http={sA} job={str(jobA)[:22]}")
(cA, itsA) = review_and_commit(tokA, sidA, jobA)
sB, dB, jobB = do_import(tokB, sidB, srcB)
(cB, itsB) = review_and_commit(tokB, sidB, jobB)
P("3 B: same real identifier imported by second seller", bool(jobB), f"job={str(jobB)[:22]}")

def link_of(sid, gv):
    return sql(f"select id from ubid_source_link where seller_id='{sid}' and external_variant_id='{gv}'")
linkA, linkB = link_of(sidA, GID_V_A), link_of(sidB, GID_V_B)
P("4 durable source link exists for each seller", bool(linkA) and bool(linkB),
  f"A={linkA[:20]} B={linkB[:20]}")

# ---------------------------------------------------------------- 3. the core expectation
def canon():
    return sql(f"""select v.product_id, v.id from product_variant v
                    where v.ean='{BAR}' and v.deleted_at is null""")
rowsc = [r for r in canon().split('\n') if r]
prod_ids = set(r.split('|')[0] for r in rowsc)
var_ids  = set(r.split('|')[1] for r in rowsc)
P("5 ONE CanonicalProduct for the shared identifier", len(prod_ids) == 1, f"products={len(prod_ids)}")
P("5 appropriate Variant", len(var_ids) == 1, f"variants={len(var_ids)}")
VAR = list(var_ids)[0] if var_ids else ''
PROD = list(prod_ids)[0] if prod_ids else ''

def offer_of(sid):
    return sql(f"select id from offer where variant_id='{VAR}' and seller_id='{sid}' and deleted_at is null")
offA, offB = offer_of(sidA), offer_of(sidB)
P("5 TWO SellerOffers, one per seller", bool(offA) and bool(offB) and offA != offB,
  f"A={offA[:18]} B={offB[:18]}")

def php(offer):
    # The seller's listing price is a BASE price. A negotiated or promotional price
    # carries the same offer_id rule, so a read without this filter returns both and
    # 'the seller's price' stops being a single number.
    return sql(f"""select p.amount from price p join price_rule pr on pr.price_id=p.id
                    and pr.attribute='offer_id' and pr.value='{offer}' and pr.deleted_at is null
                   where p.deleted_at is null and p.currency_code='php'
                     and p.price_list_id is null""")

def php_base_id(offer):
    # the seller's OWN base price row: never a price-list (negotiated / promotional) price
    return sql(f"""select p.id from price p join price_rule pr on pr.price_id=p.id
                    and pr.attribute='offer_id' and pr.value='{offer}' and pr.deleted_at is null
                   where p.deleted_at is null and p.currency_code='php' and p.price_list_id is null""")
def stock(offer):
    return sql(f"""select il.stocked_quantity from offer_inventory_item oii
                    join inventory_level il on il.inventory_item_id=oii.inventory_item_id and il.deleted_at is null
                   where oii.offer_id='{offer}' and oii.deleted_at is null""")

pA, pB = php(offA), php(offB)
P("5 TWO independent PHP prices", pA and pB and pA != pB, f"A=₱{pA} B=₱{pB}")
qA, qB = stock(offA), stock(offB)
P("5 TWO independent inventory positions", qA and qB and qA != qB, f"A={qA} B={qB}")

# ------------------------------------------------- 3b. pricing isolation (P0-2 / P0-3)
# A negotiated price (PriceProposal, ADR-005) lives in its OWN price list on the
# SAME PriceSet as the seller's base price. Neither a Shopify sync nor a seller
# price edit may read it as the listing price, overwrite it, or delete it. This
# is the substrate Flash Deals will share, so it is asserted here.
PL, PP, PRULE, LNK = f'plist_acc{ts}', f'price_acc{ts}', f'prule_acc{ts}', f'oolnk_acc{ts}'
pset_acc = sql(f"select price_set_id from price where id='{php_base_id(offA)}'")
sql(f"""insert into price_list (id,title,description,type,status,starts_at,ends_at,rules_count,created_at,updated_at)
        values ('{PL}','acceptance negotiated','P0-2/P0-3 fixture','sale','active',
                now()-interval '1 minute', now()+interval '2 hours',0,now(),now())""")
sql(f"""insert into price (id,title,price_set_id,currency_code,amount,raw_amount,rules_count,price_list_id,created_at,updated_at)
        values ('{PP}','negotiated','{pset_acc}','php',900,'{{"value":"900","precision":20}}'::jsonb,1,'{PL}',now(),now())""")
sql(f"""insert into price_rule (id,price_id,attribute,value,operator,priority,created_at,updated_at)
        values ('{PRULE}','{PP}','offer_id','{offA}','eq',0,now(),now())""")
def negotiated():
    return sql(f"select coalesce((select amount::text from price where id='{PP}' and deleted_at is null),'GONE')")
P("5b negotiated price seeded on the seller's own PriceSet", negotiated() == '900', f"negotiated=₱{negotiated()}")

# ---------------------------------------------------------------- 4. isolation of change
ctl('variant', {'domain': SHOP_A, 'variantId': VID_A, 'price': '1999.00'})
ctl('emit', {'domain': SHOP_A, 'topic': 'products/update', 'payload': {'id': PID_A}})
got = wait_until(lambda: php(offA) if php(offA) not in (pA, '') else None)
P("6 Shopify A price change affects only A",
  float(php(offA) or 0) == 1999.0 and php(offB) == pB, f"A ₱{pA}→₱{php(offA)}  B ₱{php(offB)} unchanged")

# P0-2: the sync reads the seller's BASE price. A negotiated price carries the same
# offer_id rule, so an unfiltered read treats it as the listing price and the sync
# overwrites or deletes one of them.
P("6b a Shopify sync leaves a negotiated price untouched", negotiated() == '900',
  f"negotiated=₱{negotiated()} (expected ₱900)")
P("6c the seller's base price is the one that synced", float(php(offA) or 0) == 1999.0,
  f"base=₱{php(offA)}")

# P0-3: a negotiated price that is offer-linked counts as 'owned' by the offer, and a
# base-price edit that does not pass it back deletes it.
sql(f"""insert into offer_offer_pricing_price (offer_id, price_id, id, created_at, updated_at)
        values ('{offA}','{PP}','{LNK}',now(),now()) on conflict do nothing""")
s_pe, d_pe = call('POST', f'/vendor/offers/{offA}',
                  {'prices': [{'id': php_base_id(offA), 'amount': 1888, 'currency_code': 'php'}]},
                  tok=tokA, sid=sidA)
P("6d a linked negotiated price survives a seller base-price edit",
  negotiated() == '900' and float(php(offA) or 0) == 1888.0,
  f"http={s_pe} negotiated=₱{negotiated()} base=₱{php(offA)}")
sql(f"delete from offer_offer_pricing_price where id='{LNK}'")
# put the price back where the rest of the suite expects it
call('POST', f'/vendor/offers/{offA}',
     {'prices': [{'id': php_base_id(offA), 'amount': 1999, 'currency_code': 'php'}]}, tok=tokA, sid=sidA)

ctl('variant', {'domain': SHOP_A, 'variantId': VID_A, 'inventoryQuantity': 2})
ctl('emit', {'domain': SHOP_A, 'topic': 'inventory_levels/update', 'payload': {'inventory_item_id': IID_A}})
wait_until(lambda: stock(offA) == '2')
P("7 Shopify A inventory change affects only A",
  stock(offA) == '2' and stock(offB) == qB, f"A {qA}→{stock(offA)}  B {stock(offB)} unchanged")

# ---------------------------------------------------------------- 5. webhook integrity
n_before = sql(f"select count(*) from ubid_webhook_event where shop_domain='{SHOP_A}'")
s, d = ctl('emit', {'domain': SHOP_A, 'topic': 'products/update', 'payload': {'id': PID_A}, 'badHmac': True})
P("8 invalid webhook HMAC is rejected 401", d.get('status') == 401, f"http={d.get('status')}")
n_after = sql(f"select count(*) from ubid_webhook_event where shop_domain='{SHOP_A}'")
P("8 and a rejected delivery is not recorded or acted on", n_before == n_after, f"{n_before} → {n_after}")

WID = f"wh-dup-{ts}"
ctl('variant', {'domain': SHOP_A, 'variantId': VID_A, 'price': '1777.00'})
s, d1 = ctl('emit', {'domain': SHOP_A, 'topic': 'products/update', 'payload': {'id': PID_A}, 'webhookId': WID})
wait_until(lambda: php(offA) == '1777' or float(php(offA) or 0) == 1777.0)
ctl('variant', {'domain': SHOP_A, 'variantId': VID_A, 'price': '1888.00'})
s, d2 = ctl('emit', {'domain': SHOP_A, 'topic': 'products/update', 'payload': {'id': PID_A}, 'webhookId': WID})
time.sleep(6)
dup_body = json.loads(d2.get('body') or '{}')
P("9 duplicate webhook is idempotent", dup_body.get('duplicate') is True and float(php(offA) or 0) == 1777.0,
  f"duplicate={dup_body.get('duplicate')} price stayed ₱{php(offA)}")

# ---------------------------------------------------------------- 6. reconciliation repairs a missed webhook
ctl('variant', {'domain': SHOP_A, 'variantId': VID_A, 'price': '1555.00'})   # no webhook emitted
before_missed = php(offA)
s, d = call('POST', f'/vendor/shopify/sources/{srcA}/sync', {'mode': 'full'}, tok=tokA, sid=sidA)
wait_until(lambda: float(php(offA) or 0) == 1555.0)
P("10 missed webhook is repaired by reconciliation", float(php(offA) or 0) == 1555.0,
  f"₱{before_missed} → ₱{php(offA)} without a delivery")

# ---------------------------------------------------------------- 7. overrides
s, d = call('POST', f'/vendor/shopify/links/{linkA}/override', {'field': 'price', 'value': 1111},
            tok=tokA, sid=sidA)
P("11 seller can override a synced field", s == 200 and d.get('status') == 'Overridden on uBid',
  f"http={s} {d.get('status')}")
ctl('variant', {'domain': SHOP_A, 'variantId': VID_A, 'price': '1666.00'})
ctl('emit', {'domain': SHOP_A, 'topic': 'products/update', 'payload': {'id': PID_A}})
time.sleep(8)
call('POST', f'/vendor/shopify/sources/{srcA}/sync', {'mode': 'full'}, tok=tokA, sid=sidA)
time.sleep(6)
P("11 override survives subsequent Shopify sync", float(php(offA) or 0) == 1111.0,
  f"Shopify says ₱1666, uBid holds ₱{php(offA)}")

s, d = call('POST', f'/vendor/shopify/links/{linkA}/release', {'field': 'price'}, tok=tokA, sid=sidA)
wait_until(lambda: float(php(offA) or 0) == 1666.0)
P("12 releasing the override resumes Shopify ownership",
  d.get('status') == 'Synced from Shopify' and float(php(offA) or 0) == 1666.0,
  f"{d.get('status')} → ₱{php(offA)}")

# ---------------------------------------------------------------- 8. duplicate initial import
off_before = sql(f"select count(*) from offer where variant_id='{VAR}' and deleted_at is null")
prod_before = sql(f"select count(*) from product_variant where ean='{BAR}' and deleted_at is null")
s2, d2b, job2 = do_import(tokA, sidA, srcA)
if job2: review_and_commit(tokA, sidA, job2)
off_after = sql(f"select count(*) from offer where variant_id='{VAR}' and deleted_at is null")
prod_after = sql(f"select count(*) from product_variant where ean='{BAR}' and deleted_at is null")
P("13 duplicate initial import is idempotent", off_before == off_after and prod_before == prod_after,
  f"offers {off_before}→{off_after}, variants {prod_before}→{prod_after}")

# ---------------------------------------------------------------- 9. deletion & uninstall
ctl('delete-product', {'domain': SHOP_A, 'id': PID_A})
ctl('emit', {'domain': SHOP_A, 'topic': 'products/delete', 'payload': {'id': PID_A}})
# Ruling 7: a source deletion withdraws the seller's listing (stock 0 + a
# metadata marker) and is reversible. `offer` has no status column and the offer
# row is deliberately never deleted, so withdrawal is asserted as it is built.
wait_until(lambda: sql(f"select coalesce((metadata->>'ubid_source_deleted')::boolean,false) from offer where id='{offA}'") == 't')
a_gone = sql(f"""select coalesce((o.metadata->>'ubid_source_deleted')::boolean,false)
                  and coalesce((select il.stocked_quantity from offer_inventory_item oii
                                 join inventory_level il on il.inventory_item_id=oii.inventory_item_id
                                  and il.deleted_at is null
                                where oii.offer_id=o.id and oii.deleted_at is null limit 1),0) = 0
                 from offer o where o.id='{offA}' and o.deleted_at is null""")
b_alive = sql(f"""select o.deleted_at is null
                    and not coalesce((o.metadata->>'ubid_source_deleted')::boolean,false)
                   from offer o where o.id='{offB}'""")
canon_alive = sql(f"select deleted_at is null from product where id='{PROD}'")
P("14 Shopify A deletion does not delete B", a_gone == 't' and b_alive == 't',
  f"A withdrawn={a_gone} B live={b_alive}")
P("14 and the canonical product is preserved", canon_alive == 't', f"product alive={canon_alive}")

ctl('emit', {'domain': SHOP_B, 'topic': 'app/uninstalled', 'payload': {}})
wait_until(lambda: sql(f"select sync_state from ubid_import_source where id='{srcB}'") in ('DISCONNECTED','disconnected'))
stB = sql(f"select sync_state from ubid_import_source where id='{srcB}'")
b_alive2 = sql(f"select deleted_at is null from offer where id='{offB}'")
canon_alive2 = sql(f"select deleted_at is null from product where id='{PROD}'")
P("15 uninstall stops sync but deletes nothing", stB.upper() == 'DISCONNECTED' and b_alive2 == 't' and canon_alive2 == 't',
  f"state={stB} offer_alive={b_alive2} product_alive={canon_alive2}")

# ---------------------------------------------------------------- 10. credential failure
ctl('revoke', {'domain': SHOP_A})
call('POST', f'/vendor/shopify/sources/{srcA}/sync', {'mode': 'full'}, tok=tokA, sid=sidA)
wait_until(lambda: sql(f"select sync_state from ubid_import_source where id='{srcA}'").upper() == 'REAUTH_REQUIRED')
stA = sql(f"select sync_state from ubid_import_source where id='{srcA}'")
P("16 revoked credential enters REAUTH_REQUIRED", stA.upper() == 'REAUTH_REQUIRED', f"state={stA}")

# ---------------------------------------------------------------- 11. currency
srcC, infoC = connect(tokA, sidA, SHOP_C)
sC, dC, jobC = do_import(tokA, sidA, srcC)
itsC = call('GET', f'/vendor/imports/{jobC}/items', tok=tokA, sid=sidA)[1].get('items', []) if jobC else []
priced = [i for i in itsC if (i.get('price_state') or '') in ('required', 'needs_price', 'missing')]
before_usd = sql("select count(*) from price where currency_code='php'")
if jobC:
    for it in itsC:
        call('POST', f'/vendor/imports/{jobC}/items/{it["id"]}', {'decision': 'accept'}, tok=tokA, sid=sidA)
    call('POST', f'/vendor/imports/{jobC}/commit', {}, tok=tokA, sid=sidA)
usd_leak = sql(f"""select count(*) from ubid_import_item where job_id='{jobC}'
                    and created_product_id is not null""") if jobC else '0'
states = ",".join(sorted(set((i.get('price_state') or '?') for i in itsC)))
P("17 non-PHP source cannot silently produce a PHP price", usd_leak == '0' and bool(itsC),
  f"price_state={states} committed={usd_leak}")

# ---------------------------------------------------------------- 12. taxonomy
dept = sql(f"""select c.name from product_category_product pcp
                join product_category c on c.id=pcp.product_category_id
               where pcp.product_id='{PROD}'""")
roots_now = sql("select count(*) from product_category where parent_category_id is null and deleted_at is null")
P("18 imported product sits inside the uBid taxonomy", bool(dept), f"department: {dept}")
P("18 an external category created no new top-level department", roots_now == '13', f"top-level departments={roots_now}")

# ---------------------------------------------------------------- 13. tenant isolation
s, d = call('GET', f'/vendor/shopify/sources/{srcA}', tok=tokB, sid=sidB)
P("19 seller B cannot read seller A's connection", s in (403, 404), f"http={s}")
s2, d2c = call('POST', f'/vendor/shopify/links/{linkA}/override', {'field': 'price', 'value': 5}, tok=tokB, sid=sidB)
P("19 seller B cannot override seller A's link", s2 in (403, 404), f"http={s2}")
s3, d3 = call('GET', '/vendor/shopify/sources', tok=tokB, sid=sidB)
ids = [x.get('id') for x in d3.get('sources', [])]
P("19 seller B's source list excludes A's", srcA not in ids, f"B sees {len(ids)} source(s)")
# and the header must not be a way to act as another seller
s4, d4 = call('GET', '/vendor/shopify/sources', tok=tokB, sid=sidA)
ids4 = [x.get('id') for x in d4.get('sources', [])]
P("19 B's token with A's seller id does not yield A's sources", srcA not in ids4,
  f"http={s4} leaked={srcA in ids4}")

# ---------------------------------------------------------------- 14. erasure ruling
# Captured before the erasure: redact() nulls credentials_ref, so afterwards
# there is no longer any way to join the source to the credential it held.
# Asserting seller-wide instead would report on unrelated sources' tokens.
ctl('emit', {'domain': SHOP_B, 'topic': 'shop/redact', 'payload': {'shop_domain': SHOP_B}})
wait_until(lambda: sql(f"select redacted_at is not null from ubid_import_source where id='{srcB}'") == 't')
red = sql(f"select redacted_at is not null from ubid_import_source where id='{srcB}'")
sec = sql(f"select count(*) from ubid_secret where id='{secB_ref0}' and deleted_at is null")
ref_cleared = sql(f"select credentials_ref is null from ubid_import_source where id='{srcB}'")
raw_left = sql(f"select count(*) from ubid_source_link where source_id='{srcB}'")
canon_after = sql(f"select deleted_at is null from product where id='{PROD}'")
offB_after = sql(f"select deleted_at is null from offer where id='{offB}'")
P("20 shop/redact erases the Shopify-side material",
  red == 't' and sec == '0' and ref_cleared == 't',
  f"redacted={red} its_credential_live={sec} ref_cleared={ref_cleared}")
P("20 uBid-native records survive the redaction", canon_after == 't' and offB_after == 't',
  f"canonical_product={canon_after} sellerB_offer={offB_after}")

# the pricing-isolation fixture is test data: remove it so it cannot accumulate
sql(f"delete from price_rule where id='{PRULE}'")
sql(f"delete from price where id='{PP}'")
sql(f"delete from price_list_rule where price_list_id='{PL}'")
sql(f"delete from price_list where id='{PL}'")

print(f"\nRESULT: {sum(R)}/{len(R)} passed")
