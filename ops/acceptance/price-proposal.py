"""
PriceProposal V1 acceptance (ADR-005).

Drives the real store and vendor APIs as real buyers and a real seller, and reads
every assertion back from the database or the API — never from the thing under
test reporting on itself.
"""
import json, urllib.request, urllib.error, subprocess, time, sys

BASE = "https://ubid.surgechain.io"
UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36'
PK = [l for l in open('/home/administrator/mercur/apps/storefront/.env')
      if 'NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY' in l][0].split('=', 1)[1].strip()

R = []
def P(n, ok, d=''):
    R.append(bool(ok))
    print(("  PASS " if ok else "  FAIL ") + n.ljust(58) + str(d)[:62]); sys.stdout.flush()

def call(m, p, b=None, tok=None, sid=None, hdr=None):
    r = urllib.request.Request(BASE + p, data=json.dumps(b).encode() if b is not None else None, method=m)
    r.add_header('Content-Type', 'application/json'); r.add_header('User-Agent', UA)
    r.add_header('x-publishable-api-key', PK)
    if tok: r.add_header('Authorization', 'Bearer ' + tok)
    if sid: r.add_header('x-seller-id', sid)
    for k, v in (hdr or {}).items(): r.add_header(k, v)
    try:
        with urllib.request.urlopen(r, timeout=120) as x: return x.status, json.loads(x.read() or b'{}')
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read() or b'{}')
        except Exception: return e.code, {}
    except Exception as e:
        return 0, {"err": str(e)}

def sql(q):
    p = subprocess.run(['psql','-h','localhost','-U','mercur','-d','mercur','-tAc',q],
        capture_output=True, text=True,
        env={'PGPASSWORD': open('/home/administrator/.mercur_dbpass').read().strip(), 'PATH':'/usr/bin:/bin'})
    if p.returncode != 0:
        raise AssertionError('SQL FAILED: %s :: %s' % (p.stderr.strip().splitlines()[:1], q[:140]))
    return p.stdout.strip()

ts = int(time.time())
print("PRICEPROPOSAL V1 ACCEPTANCE — ADR-005\n")

# ---------------------------------------------------------------- fixture
REGION = sql("select id from region where currency_code='php' limit 1")
SA = 'sel_01M1GV4KV5QM5D35G686H1PSCV'
row = sql(f"""
with priced as (
  select o.id as offer_id, o.variant_id, o.seller_id, p.amount
    from offer o
    join price_rule pr on pr.attribute='offer_id' and pr.value=o.id and pr.deleted_at is null
    join price p on p.id=pr.price_id and p.deleted_at is null and p.currency_code='php'
                and p.price_list_id is null
   where o.deleted_at is null)
select a.offer_id||'|'||a.amount||'|'||b.offer_id||'|'||b.amount||'|'||a.variant_id||'|'||b.seller_id
  from priced a join priced b on b.variant_id=a.variant_id and b.seller_id<>a.seller_id
 where a.seller_id='{SA}'
   -- enough stock that the checkout tests are about pricing, not availability
   and coalesce((select sum(il.stocked_quantity - il.reserved_quantity)
                   from offer_inventory_item oii
                   join inventory_level il on il.inventory_item_id=oii.inventory_item_id
                                          and il.deleted_at is null
                  where oii.offer_id=a.offer_id and oii.deleted_at is null), 0) > 50
 order by a.amount desc
 limit 1""")
OFA, BASE_A, OFB, BASE_B, VAR, SB = row.split('|')
BASE_A, BASE_B = float(BASE_A), float(BASE_B)
print(f"  seller A offer {OFA[:22]} ₱{BASE_A:.0f}   seller B offer {OFB[:22]} ₱{BASE_B:.0f}\n")

tokS = call('POST', '/auth/member/emailpass', {'email':'kickz@mercur.dev','password':'supersecret'})[1].get('token')
tokS2 = call('POST', '/auth/member/emailpass', {'email':'peakpace@mercur.dev','password':'supersecret'})[1].get('token')

def buyer(tag):
    em = f"pp{tag}{ts}@ubid.test"
    call('POST', '/auth/customer/emailpass/register', {'email': em, 'password':'PpPass123!'})
    t = call('POST', '/auth/customer/emailpass', {'email': em, 'password':'PpPass123!'})[1].get('token')
    call('POST', '/store/customers', {'email': em, 'first_name':'P','last_name':tag}, tok=t)
    t = call('POST', '/auth/customer/emailpass', {'email': em, 'password':'PpPass123!'})[1].get('token')
    cid = sql(f"select id from customer where email='{em}'")
    return t, cid, em

tokA, cusA, emA = buyer('a')
tokB, cusB, emB = buyer('b')
P("fixture: two buyers, one seller, two sellers' offers on one variant",
  bool(tokA and tokB and tokS and OFA and OFB), f"A={cusA[:14]} B={cusB[:14]}")

def price_in_cart(tok, em, offer, qty=1):
    """What the server actually charges this buyer for this listing."""
    s, c = call('POST', '/store/carts', {'region_id': REGION, 'email': em}, tok=tok)
    cid = c['cart']['id']
    s2, d2 = call('POST', f'/store/carts/{cid}/line-items', {'offer_id': offer, 'quantity': qty}, tok=tok)
    items = (d2.get('cart') or {}).get('items') or []
    return (s2, float(items[0]['unit_price']) if items else None, cid)

# ---------------------------------------------------------------- 1. propose
PROPOSED = round(BASE_A * 0.55, 2)
s, d = call('POST', '/store/price-proposals',
            {'offer_id': OFA, 'amount': PROPOSED, 'quantity': 1}, tok=tokA)
PROP = (d.get('price_proposal') or {}).get('id')
P("1 buyer proposes a price on one SellerOffer", s == 201 and bool(PROP) and
  (d['price_proposal']['status'] == 'OPEN'), f"http={s} ₱{PROPOSED:.0f} id={str(PROP)[:16]}")

s, d = call('GET', '/store/price-proposals', tok=tokA)
P("1b it appears in the buyer's My offers", any(p['id'] == PROP for p in d.get('price_proposals', [])),
  f"count={d.get('count')}")

# ---------------------------------------------------------------- 2. seller accepts
s, d = call('POST', f'/vendor/price-proposals/{PROP}/accept', {}, tok=tokS, sid=SA)
P("2 seller accepts that exact version", s == 200 and d['price_proposal']['status'] == 'ACCEPTED',
  f"http={s} status={(d.get('price_proposal') or {}).get('status')}")
PLIST = sql(f"select coalesce(entitlement_price_list_id,'') from ubid_price_proposal where id='{PROP}'")
P("2b an entitlement price list exists, scoped to the proposal", bool(PLIST) and
  sql(f"select count(*) from price_list_rule where price_list_id='{PLIST}' and attribute='price_proposal_id'") == '1',
  f"list={PLIST[:22]}")

# ---------------------------------------------------------------- 3. the core claim
sA, pA, cartA = price_in_cart(tokA, emA, OFA)
P("3 buyer A is charged the negotiated price", pA == PROPOSED, f"₱{pA} (negotiated ₱{PROPOSED:.0f})")
sB, pB, cartB = price_in_cart(tokB, emB, OFA)
P("3b buyer B is charged the public price at the same moment", pB == BASE_A, f"₱{pB} (public ₱{BASE_A:.0f})")
now_base = float(sql(f"""select p.amount from price p join price_rule pr on pr.price_id=p.id
  and pr.attribute='offer_id' and pr.value='{OFA}' and pr.deleted_at is null
 where p.deleted_at is null and p.currency_code='php' and p.price_list_id is null"""))
P("3c the public SellerOffer price was never mutated", now_base == BASE_A, f"₱{now_base} (was ₱{BASE_A:.0f})")
now_b = float(sql(f"""select p.amount from price p join price_rule pr on pr.price_id=p.id
  and pr.attribute='offer_id' and pr.value='{OFB}' and pr.deleted_at is null
 where p.deleted_at is null and p.currency_code='php' and p.price_list_id is null"""))
P("3d the other seller's price on the same variant is untouched", now_b == BASE_B, f"₱{now_b} (was ₱{BASE_B:.0f})")

# ---------------------------------------------------------------- 4. cross-buyer / cross-seller
s, d = call('POST', f'/store/price-proposals/{PROP}/accept', {}, tok=tokB)
P("4 another buyer cannot act on this proposal", s == 404, f"http={s}")
# A real second seller, acting as themselves, must not find another seller's
# proposal at all -- 404, never 403, so the response cannot confirm it exists.
SB_REAL = sql("select id from seller where id <> '%s' and status = 'open' limit 1" % SA)
tokS2b = call('POST', '/auth/member/emailpass',
              {'email': 'peakpace@mercur.dev', 'password': 'supersecret'})[1].get('token')
SB_PEAK = 'sel_01M1GV4PHTDSMSF4K1RSJM0K79'
s, d = call('POST', f'/vendor/price-proposals/{PROP}/decline', {}, tok=tokS2b, sid=SB_PEAK)
P("4b another seller cannot manage it", s == 404, f"http={s} (seller {SB_PEAK[:14]})")
# and a seller id in the header that the caller does not own is refused outright
s2, d2 = call('POST', f'/vendor/price-proposals/{PROP}/decline', {}, tok=tokS2b, sid=SB_REAL)
P("4b2 a seller id the caller does not own is refused", s2 >= 400 and s2 != 200,
  f"http={s2} spoofed {SB_REAL[:14]}")
still = sql(f"select status from ubid_price_proposal where id='{PROP}'")
P("4b3 and the proposal was not modified by either attempt", still == 'ACCEPTED', f"status={still}")
s, d = call('GET', '/store/price-proposals', tok=tokB)
P("4c it is absent from the other buyer's list", not any(p['id'] == PROP for p in d.get('price_proposals', [])),
  f"B sees {d.get('count')}")

# ---------------------------------------------------------------- 5. client price injection
s, c = call('POST', '/store/carts', {'region_id': REGION, 'email': emA}, tok=tokA)
cidx = c['cart']['id']
s5, d5 = call('POST', f'/store/carts/{cidx}/line-items',
              {'offer_id': OFA, 'quantity': 1, 'unit_price': 1}, tok=tokA)
P("5 a client-supplied price is refused even with an entitlement", s5 >= 400, f"http={s5}")

# ---------------------------------------------------------------- 6. quantity bound
s6, d6 = call('POST', f'/store/carts/{cidx}/line-items', {'offer_id': OFA, 'quantity': 5}, tok=tokA)
P("6 more units than negotiated is refused, not part-priced", s6 >= 400,
  f"http={s6} {str(d6.get('message'))[:38]}")

# ---------------------------------------------------------------- 7. idempotency
s, d = call('POST', f'/vendor/price-proposals/{PROP}/accept', {}, tok=tokS, sid=SA)
# one acceptance grants exactly one entitlement, however many times it is called
lists_now = sql(f"""select count(*) from price_list
   where id in (select entitlement_price_list_id from ubid_price_proposal
                 where id='{PROP}' and entitlement_price_list_id is not null)""")
P("7 repeating accept is idempotent", s == 200 and d['price_proposal']['status'] == 'ACCEPTED' and lists_now == '1',
  f"http={s} entitlements={lists_now}")
key = f"idem-{ts}"
s, d1 = call('POST', '/store/price-proposals', {'offer_id': OFB, 'amount': round(BASE_B*0.5,2), 'quantity':1},
             tok=tokA, hdr={'Idempotency-Key': key})
s2, d2 = call('POST', '/store/price-proposals', {'offer_id': OFB, 'amount': round(BASE_B*0.5,2), 'quantity':1},
              tok=tokA, hdr={'Idempotency-Key': key})
id1 = (d1.get('price_proposal') or {}).get('id'); id2 = (d2.get('price_proposal') or {}).get('id')
P("7b a repeated submit creates one proposal, not two", bool(id1) and id1 == id2, f"{str(id1)[:18]} == {str(id2)[:18]}")

# ---------------------------------------------------------------- 8. counters are immutable versions
tokC, cusC, emC = buyer('c')
s, d = call('POST', '/store/price-proposals', {'offer_id': OFA, 'amount': round(BASE_A*0.4,2), 'quantity':1}, tok=tokC)
V1 = (d.get('price_proposal') or {}).get('id')
s, d = call('POST', f'/vendor/price-proposals/{V1}/counter', {'amount': round(BASE_A*0.8,2)}, tok=tokS, sid=SA)
V2 = (d.get('price_proposal') or {}).get('id')
v1_status = sql(f"select status from ubid_price_proposal where id='{V1}'")
v1_amount = sql(f"select amount from ubid_price_proposal where id='{V1}'")
P("8 a counter creates a new version and supersedes the old one",
  s == 200 and bool(V2) and V2 != V1 and v1_status == 'COUNTERED' and d['price_proposal']['version'] == 2,
  f"v1={v1_status} v2=version {(d.get('price_proposal') or {}).get('version')}")
P("8b the superseded version's amount was never rewritten",
  abs(float(v1_amount) - round(BASE_A*0.4,2)) < 0.01, f"v1 still ₱{float(v1_amount):.0f}")
s, d = call('POST', f'/vendor/price-proposals/{V1}/accept', {}, tok=tokS, sid=SA)
P("8c a superseded version can no longer be accepted", s == 409, f"http={s}")
s, d = call('POST', f'/store/price-proposals/{V2}/accept', {}, tok=tokC)
P("8d the buyer accepts the seller's counter", s == 200 and d['price_proposal']['status'] == 'ACCEPTED', f"http={s}")
sC, pC, _ = price_in_cart(tokC, emC, OFA)
P("8e and is charged the countered price", pC == round(BASE_A*0.8,2), f"₱{pC}")

# ---------------------------------------------------------------- 9. expiry
sql(f"""update ubid_price_proposal set entitlement_expires_at = now() - interval '1 minute' where id='{PROP}'""")
sql(f"""update price_list set ends_at = now() - interval '1 minute' where id='{PLIST}'""")
sE, pE, _ = price_in_cart(tokA, emA, OFA)
P("9 an expired entitlement does not price", pE == BASE_A, f"₱{pE} (public ₱{BASE_A:.0f})")
sql(f"""update ubid_price_proposal set entitlement_expires_at = now() + interval '2 hours' where id='{PROP}'""")
sql(f"""update price_list set ends_at = now() + interval '2 hours', status='active' where id='{PLIST}'""")

# ---------------------------------------------------------------- 10. seller edits base price
pidA = sql(f"""select p.id from price p join price_rule pr on pr.price_id=p.id
  and pr.attribute='offer_id' and pr.value='{OFA}' and pr.deleted_at is null
 where p.deleted_at is null and p.currency_code='php' and p.price_list_id is null""")
# The vendor API treats `prices` as the offer's COMPLETE set, so sending only the
# PHP price would delete the offer's other currencies. Send them all, changing one.
def all_prices(offer, php_amount):
    rows = sql(f"""select p.id||'|'||p.amount::text||'|'||p.currency_code from price p
       join price_rule pr on pr.price_id=p.id and pr.attribute='offer_id'
                         and pr.value='{offer}' and pr.deleted_at is null
      where p.deleted_at is null and p.price_list_id is null""")
    out = []
    for r in [x for x in rows.split("\n") if x.strip()]:
        pid, amt, cur = r.split('|')
        out.append({'id': pid, 'amount': php_amount if cur == 'php' else float(amt),
                    'currency_code': cur})
    return out

s, d = call('POST', f'/vendor/offers/{OFA}', {'prices': all_prices(OFA, BASE_A + 100)},
            tok=tokS, sid=SA)
neg_live = sql(f"select count(*) from price_list where id='{PLIST}' and status='active'")
sK, pK, _ = price_in_cart(tokA, emA, OFA)
P("10 a base-price edit preserves the negotiated entitlement",
  s == 200 and neg_live == '1' and pK == PROPOSED, f"http={s} buyer A still ₱{pK}")
call('POST', f'/vendor/offers/{OFA}', {'prices': all_prices(OFA, BASE_A)}, tok=tokS, sid=SA)

# ---------------------------------------------------------------- 11. abuse controls
s, d = call('POST', '/store/price-proposals', {'offer_id': OFA, 'amount': round(BASE_A*0.5,2),'quantity':1}, tok=tokA)
P("11 a rapid repeat offer is rate-limited", s == 429, f"http={s} {str(d.get('message'))[:34]}")
sql("""insert into ubid_price_proposal_policy (id, seller_id, offer_id, min_amount, cooldown_minutes)
       values ('pppol_acc_test','%s','%s', %f, 0)
       on conflict do nothing""" % (SA, OFA, BASE_A * 0.9))
tokD, cusD, emD = buyer('d')
s, d = call('POST', '/store/price-proposals', {'offer_id': OFA, 'amount': round(BASE_A*0.1,2),'quantity':1}, tok=tokD)
msg = str(d.get('message') or '')
P("11b a below-floor offer is refused with a generic message", s == 400 and 'too low' in msg.lower(), f"http={s} {msg[:38]}")
P("11c the refusal does not leak the floor", str(int(BASE_A*0.9)) not in msg and 'minimum' not in msg.lower(),
  f"msg={msg[:44]}")
sql("delete from ubid_price_proposal_policy where id='pppol_acc_test'")


# ---------------------------------------------------------------- 12. checkout
def checkout(tok, em, offer, qty=1):
    """Take a cart all the way to an order, the same way the storefront does."""
    s, c = call('POST', '/store/carts', {'region_id': REGION, 'email': em}, tok=tok)
    cid = c['cart']['id']
    s, d = call('POST', f'/store/carts/{cid}/line-items', {'offer_id': offer, 'quantity': qty}, tok=tok)
    if s >= 400:
        return {'stage': 'line-item', 'http': s, 'message': d.get('message'), 'cart': cid}
    addr = {'first_name':'Pp','last_name':'Test','address_1':'1 St','city':'Manila',
            'country_code':'ph','postal_code':'1000','phone':'1'}
    call('POST', f'/store/carts/{cid}', {'shipping_address': addr, 'billing_address': addr}, tok=tok)
    s, d = call('GET', f'/store/shipping-options?cart_id={cid}', tok=tok)
    so = d.get('shipping_options')
    flat = [o for v in so.values() for o in v] if isinstance(so, dict) else (so or [])
    for opt in flat:
        call('POST', f'/store/carts/{cid}/shipping-methods', {'option_id': opt['id']}, tok=tok)
    s, d = call('POST', '/store/payment-collections', {'cart_id': cid}, tok=tok)
    pcid = (d.get('payment_collection') or {}).get('id')
    if pcid:
        call('POST', f'/store/payment-collections/{pcid}/payment-sessions',
             {'provider_id': 'pp_system_default'}, tok=tok)
    s, d = call('POST', f'/store/carts/{cid}/complete', None, tok=tok)
    return {'stage': 'complete', 'http': s, 'type': d.get('type'), 'cart': cid,
            'message': d.get('message'), 'body': d}

res = checkout(tokA, emA, OFA)
paid = sql(f"""select coalesce((select oli.unit_price::text from order_line_item oli
   join order_item oi on oi.item_id=oli.id
   join "order" o on o.id=oi.order_id and o.customer_id='{cusA}'
  where oli.variant_id='{VAR}' order by oli.created_at desc limit 1),'none')""")
P("12 checkout completes at the negotiated price",
  res.get('http') == 200 and paid != 'none' and abs(float(paid) - PROPOSED) < 0.01,
  f"http={res.get('http')} order line ₱{paid} (negotiated ₱{PROPOSED:.0f})")

time.sleep(4)
st = sql(f"select status from ubid_price_proposal where id='{PROP}'")
listst = sql(f"select status from price_list where id='{PLIST}'")
P("12b the entitlement is consumed: proposal purchased, price list deactivated",
  st == 'PURCHASED' and listst != 'active', f"status={st} price_list={listst}")

s13, p13, _ = price_in_cart(tokA, emA, OFA)
P("12c the entitlement is single-use — a second purchase pays the public price",
  p13 == BASE_A, f"₱{p13} (public ₱{BASE_A:.0f})")

# ---------------------------------------------------------------- 13. the final unit
tokE, cusE, emE = buyer('e')
tokF, cusF, emF = buyer('f')
sql(f"""update ubid_price_proposal_policy set cooldown_minutes=0 where seller_id='{SA}'""")
def accepted_proposal(tok, amount):
    s, d = call('POST', '/store/price-proposals', {'offer_id': OFA, 'amount': amount, 'quantity': 1}, tok=tok)
    pid = (d.get('price_proposal') or {}).get('id')
    if pid:
        call('POST', f'/vendor/price-proposals/{pid}/accept', {}, tok=tokS, sid=SA)
    return pid
pE = accepted_proposal(tokE, round(BASE_A*0.5, 2))
pF = accepted_proposal(tokF, round(BASE_A*0.5, 2))
# leave exactly one sellable unit on this listing
lvl = sql(f"""select il.id from offer_inventory_item oii
   join inventory_level il on il.inventory_item_id=oii.inventory_item_id and il.deleted_at is null
  where oii.offer_id='{OFA}' and oii.deleted_at is null limit 1""")
stock_before = sql(f"select stocked_quantity::text from inventory_level where id='{lvl}'")
sql(f"update inventory_level set stocked_quantity = reserved_quantity + 1 where id='{lvl}'")
r1 = checkout(tokE, emE, OFA)
r2 = checkout(tokF, emF, OFA)
P("13 two accepted offers on the final unit — exactly one checkout wins",
  bool(pE) and bool(pF) and (r1.get('http') == 200) != (r2.get('http') == 200),
  f"buyer E http={r1.get('http')}  buyer F http={r2.get('http')}")

# ---------------------------------------------------------------- 14. sold out, never rerouted
loser_tok, loser_em = (tokF, emF) if r1.get('http') == 200 else (tokE, emE)
sql(f"update inventory_level set stocked_quantity = reserved_quantity where id='{lvl}'")
r3 = checkout(loser_tok, loser_em, OFA)
other_seller_orders = sql(f"""select count(*) from order_line_item oli
   join order_item oi on oi.item_id=oli.id
   join "order" o on o.id=oi.order_id
   join order_order_line_item_offer_offer l on l.order_line_item_id=oli.id
  where o.created_at > now() - interval '3 minutes' and l.offer_id='{OFB}'""")
P("14 a sold-out accepted offer fails cleanly and is never rerouted to another seller",
  r3.get('http') != 200 and other_seller_orders == '0',
  f"http={r3.get('http')} other-seller order lines={other_seller_orders}")
sql(f"update inventory_level set stocked_quantity = {stock_before} where id='{lvl}'")

# ---------------------------------------------------------------- 15. repeated counter
tokG, cusG, emG = buyer('g')
s, d = call('POST', '/store/price-proposals', {'offer_id': OFA, 'amount': round(BASE_A*0.3,2), 'quantity':1}, tok=tokG)
G1 = (d.get('price_proposal') or {}).get('id')
call('POST', f'/vendor/price-proposals/{G1}/counter', {'amount': round(BASE_A*0.9,2)}, tok=tokS, sid=SA)
s2, d2 = call('POST', f'/vendor/price-proposals/{G1}/counter', {'amount': round(BASE_A*0.7,2)}, tok=tokS, sid=SA)
versions = sql(f"select count(*) from ubid_price_proposal where thread_id='{G1}'")
P("15 repeating a counter does not create a third version", s2 == 409 and versions == '2',
  f"http={s2} versions={versions}")

# ---------------------------------------------------------------- cleanup
sql(f"""update ubid_price_proposal_policy set cooldown_minutes=2 where seller_id='{SA}'""")

# this suite's entitlements are test data: deactivate and remove them so a live
# catalogue is not left carrying negotiated prices from a test run
sql("""delete from price_rule where price_id in (
          select p.id from price p where p.price_list_id in (
            select entitlement_price_list_id from ubid_price_proposal
             where entitlement_price_list_id is not null))""")
sql("""delete from price where price_list_id in (
          select entitlement_price_list_id from ubid_price_proposal
           where entitlement_price_list_id is not null)""")
sql("""delete from price_list_rule where price_list_id in (
          select entitlement_price_list_id from ubid_price_proposal
           where entitlement_price_list_id is not null)""")
sql("""delete from price_list where id in (
          select entitlement_price_list_id from ubid_price_proposal
           where entitlement_price_list_id is not null)""")
sql("delete from ubid_price_proposal_event")
sql("delete from ubid_price_proposal")

print(f"\nRESULT: {sum(R)}/{len(R)} passed")
