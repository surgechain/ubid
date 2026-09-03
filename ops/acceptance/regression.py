import json, urllib.request, urllib.error, time, subprocess
BASE = "https://ubid.surgechain.io"
UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36'
PK = open('/home/administrator/mercur/apps/storefront/.env').read().split('NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY=')[1].split('\n')[0].strip()

def call(m, p, b=None, tok=None, sid=None):
    r = urllib.request.Request(BASE + p, data=json.dumps(b).encode() if b is not None else None, method=m)
    r.add_header('Content-Type', 'application/json'); r.add_header('User-Agent', UA)
    r.add_header('x-publishable-api-key', PK)
    if tok: r.add_header('Authorization', 'Bearer ' + tok)
    if sid: r.add_header('x-seller-id', sid)
    try:
        with urllib.request.urlopen(r, timeout=60) as x: return x.status, json.loads(x.read() or b'{}')
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read() or b'{}')
        except Exception: return e.code, {}

def sql(q):
    p = subprocess.run(['psql','-h','localhost','-U','mercur','-d','mercur','-tAc',q], capture_output=True, text=True,
                       env={'PGPASSWORD': open('/home/administrator/.mercur_dbpass').read().strip(), 'PATH':'/usr/bin:/bin'})
    # A failed query must never read as an empty result: that is how a check
    # against a column that does not exist quietly reports success.
    if p.returncode != 0:
        raise AssertionError('SQL FAILED: %s :: %s' % (p.stderr.strip().splitlines()[0:1], q[:160]))
    return p.stdout.strip()

results = []
def check(n, ok, ev):
    results.append(ok)
    print(("  PASS " if ok else "  FAIL ") + n.ljust(28) + " " + str(ev)[:110])

ts = int(time.time())
print("REGRESSION GATE — uBid Storefront V1")
print()

s, d = call('GET', '/store/regions'); rid = d['regions'][0]['id']
check('regions', s == 200 and bool(rid), f"http={s}")

s, d = call('GET', '/store/products?q=Meridian&limit=5&region_id=' + rid)
check('1 search', s == 200 and d.get('count', 0) > 0, f"http={s} hits={d.get('count')}")

s, d = call('GET', '/store/product-categories?limit=100')
check('2 categories', s == 200 and len(d.get('product_categories', [])) > 0, f"http={s} n={len(d.get('product_categories',[]))}")

s, d = call('GET', f'/store/products?limit=5&region_id={rid}&fields=*variants.calculated_price')
prods = d.get('products', []); p0 = prods[0] if prods else {}
check('3 product listing', s == 200 and len(prods) > 0, f"http={s} count={d.get('count')}")

s, d = call('GET', f"/store/products/{p0.get('id')}?region_id={rid}&fields=*variants.calculated_price")
pd = d.get('product', {}); variants = pd.get('variants', [])
check('4 product detail', s == 200 and bool(pd.get('handle')), f"http={s} handle={pd.get('handle')}")
check('5 variants', len(variants) > 0, f"n={len(variants)} first={variants[0].get('title') if variants else '-'}")
cp = (variants[0].get('calculated_price') or {}) if variants else {}
check('6 prices', cp.get('calculated_amount') is not None, f"{cp.get('calculated_amount')} {cp.get('currency_code')}")

s, d = call('GET', '/store/offers?limit=40')
offers = d.get('offers', [])
o1 = offers[0]; o2 = next((o for o in offers if o['seller_id'] != o1['seller_id']), None)
check('7 SellerOffer selection', s == 200 and bool(o2), f"http={s} offers={d.get('count')} two_distinct_sellers={bool(o2)}")

em = f"reg{ts}@ubid.test"
s, d = call('POST', '/auth/customer/emailpass/register', {'email': em, 'password': 'RegPass123!'}); tok = d.get('token')
call('POST', '/store/customers', {'email': em, 'first_name': 'Reg', 'last_name': 'Test'}, tok=tok)
s, d = call('POST', '/auth/customer/emailpass', {'email': em, 'password': 'RegPass123!'}); tok = d.get('token')
s2, d2 = call('GET', '/store/customers/me', tok=tok)
check('8 authentication', bool(tok) and s2 == 200, f"login={s} me={s2}")

s, c = call('POST', '/store/carts', {'region_id': rid, 'email': em}, tok=tok); cid = c['cart']['id']
s, d = call('POST', f'/store/carts/{cid}/line-items', {'offer_id': o1['id'], 'quantity': 1}, tok=tok)
check('9 cart', s == 200 and len(d.get('cart', {}).get('items', [])) == 1, f"http={s} items={len(d.get('cart',{}).get('items',[]))}")

s, d = call('POST', f'/store/carts/{cid}/line-items', {'offer_id': o2['id'], 'quantity': 1}, tok=tok)
items = d.get('cart', {}).get('items', [])
check('10 multi-vendor cart', s == 200 and len(items) == 2, f"http={s} items={len(items)} total={d.get('cart',{}).get('total')}")

addr = {'first_name':'Reg','last_name':'Test','address_1':'1 St','city':'Berlin','country_code':'de','postal_code':'10115','phone':'1'}
call('POST', f'/store/carts/{cid}', {'shipping_address': addr, 'billing_address': addr}, tok=tok)
s, d = call('GET', f'/store/shipping-options?cart_id={cid}', tok=tok)
so = d.get('shipping_options')
flat = [o for v in so.values() for o in v] if isinstance(so, dict) else (so or [])
for opt in flat:
    call('POST', f'/store/carts/{cid}/shipping-methods', {'option_id': opt['id']}, tok=tok)
check('11 shipping (per seller)', len(flat) > 0, f"groups={len(so) if isinstance(so,dict) else 'flat'} options={len(flat)}")

s, d = call('POST', '/store/payment-collections', {'cart_id': cid}, tok=tok)
pcid = d['payment_collection']['id']
call('POST', f'/store/payment-collections/{pcid}/payment-sessions', {'provider_id': 'pp_system_default'}, tok=tok)

res_before = int(sql("select count(*) from reservation_item where deleted_at is null"))
com_before = int(sql("select count(*) from commission_line"))
ord_before = int(sql('select count(*) from "order" where deleted_at is null'))

s, d = call('POST', f'/store/carts/{cid}/complete', None, tok=tok)
og = (d.get('order_group') or {})
check('12 checkout', s == 200 and d.get('type') == 'order_group', f"http={s} type={d.get('type')}")
check('13 OrderGroup creation', bool(og.get('id')), f"id={og.get('id')} seller_count={og.get('seller_count')}")

res_after = int(sql("select count(*) from reservation_item where deleted_at is null"))
com_after = int(sql("select count(*) from commission_line"))
ord_after = int(sql('select count(*) from "order" where deleted_at is null'))
check('14 inventory reservation', res_after > res_before, f"reservation_item {res_before} -> {res_after}")
check('15 commission creation', com_after > com_before, f"commission_line {com_before} -> {com_after}")
check('   orders per seller', ord_after - ord_before == 2, f"orders {ord_before} -> {ord_after}")

sem = f"regsell{ts}@ubid.test"
s, d = call('POST', '/auth/member/emailpass/register', {'email': sem, 'password': 'SellPass123!'}); stok = d.get('token')
body = {'name': f'Reg Store {ts}', 'handle': f'reg-store-{ts}', 'email': sem, 'currency_code': 'eur', 'member_email': sem,
        'first_name': 'R', 'last_name': 'S',
        'address': {'address_1':'1 St','city':'Berlin','country_code':'de','postal_code':'10115','phone':'1'},
        'professional_details': {'company_name':'R','company_address':'1','city':'B','state':'B','postcode':'1','country':'de','tax_id':'D1'},
        'payment_details': {'account_holder':'R','account_number':'DE89370400440532013000'}}
s, d = call('POST', '/vendor/sellers', body, tok=stok)
sid = (d.get('seller') or {}).get('id')
check('16 seller registration', s in (200,201) and bool(sid), f"http={s} status={(d.get('seller') or {}).get('status')}")
s, d = call('POST', '/auth/member/emailpass', {'email': sem, 'password': 'SellPass123!'})
stok = d.get('token')
s2, d2 = call('GET', '/vendor/sellers/me', tok=stok, sid=sid)
check('17 seller login', s == 200 and s2 == 200, f"login={s} sellers/me={s2}")
s3, d3 = call('POST', '/vendor/promotions', {'code': f'REG{ts}', 'type': 'standard',
              'application_method': {'type':'fixed','target_type':'order','value':5,'currency_code':'eur'}}, tok=stok, sid=sid)
check('18 pending-seller guard', s3 == 403, f"write attempt http={s3} (403 expected)")

# --- frozen invariants of the CSV import baseline (e7ec45b / afc6577 / 7a945a0) ---

# 19. Inventory ledger consistency. reserved_quantity is a stored column, so a
# reservation deleted underneath an order (or an order deleted over a live
# reservation) leaves stock held by nothing. That drift is silent: the catalogue
# looks fine and units simply stop being sellable. Checked here because it is
# cheap and because it already happened once.
drift = sql("""
select count(*) from inventory_level il
 where il.deleted_at is null
   and il.reserved_quantity <> coalesce(
     (select sum(ri.quantity) from reservation_item ri
       where ri.inventory_item_id = il.inventory_item_id
         and ri.location_id = il.location_id
         and ri.deleted_at is null), 0)""")
check('19 inventory reconciliation', drift == '0', f"inventory_level rows disagreeing with live reservations: {drift}")

# 20. Seller pricing stays scoped by offer_id. A php price carrying a region_id
# rule instead once charged the dearest seller the cheapest seller's price.
bad_scope = sql("""
select count(*) from offer o
  join offer_offer_pricing_price l on l.offer_id = o.id and l.deleted_at is null
  join price p on p.id = l.price_id and p.deleted_at is null
 where o.deleted_at is null
   and (select count(*) from price_rule r
         where r.price_id = p.id and r.deleted_at is null and r.attribute = 'offer_id') <> 1""")
check('20 offer prices scoped by offer_id', bad_scope == '0', f"offer prices without exactly one offer_id rule: {bad_scope}")

# 21. rules_count must equal the live rule count or the price never resolves and
# the storefront shows nothing at all.
bad_count = sql("""
select count(*) from price p
 where p.deleted_at is null
   and p.rules_count <> (select count(*) from price_rule r
                          where r.price_id = p.id and r.deleted_at is null)""")
check('21 price rules_count matches live rules', bad_count == '0', f"prices with a lying rules_count: {bad_count}")

# 22. Every offer on a variant shares that variant's PriceSet, and updating a
# price set replaces its prices wholesale. One seller editing their own price
# therefore used to delete every other seller's price on the same product; the
# offer stayed listed and simply stopped having a price. This is the standing
# check that no offer has lost its price that way. It is deliberately an
# observation of live data rather than a price edit: the behavioural version of
# this test would destroy real sellers' prices on the run where it failed, so it
# lives in the Shopify acceptance suite against throwaway fixtures instead.
orphaned = sql("""
with priced as (
  select o.id, o.variant_id,
         (select count(*) from offer_offer_pricing_price l
            join price p on p.id = l.price_id and p.deleted_at is null
           where l.offer_id = o.id and l.deleted_at is null) as n
    from offer o where o.deleted_at is null)
select count(*) from priced a
 where a.n = 0
   and exists (select 1 from priced b
                where b.variant_id = a.variant_id and b.n > 0)""")
check('22 no offer lost its price to another seller', orphaned == '0',
      f"listed offers with no price, alongside a priced offer on the same variant: {orphaned}")

# 23. The browser must never be able to name its own price. `unit_price` was
# accepted from the client on add-to-cart and flowed through to a completed
# order, so any buyer could pay any amount they chose. Price is resolved
# server-side from the SellerOffer; this proves the field cannot be injected.
s, c23 = call('POST', '/store/carts', {'region_id': rid, 'email': em}, tok=tok)
cid23 = c23['cart']['id']
# Every shape a buyer might use to name their own price. Each must be refused
# outright, or ignored in favour of the server-resolved price -- never stored.
INJECTIONS = [
    ('unit_price = 1',            {'unit_price': 1}),
    ('unit_price = 0',            {'unit_price': 0}),
    ('unit_price negative',       {'unit_price': -500}),
    ('unit_price huge',           {'unit_price': 999999999}),
    ('unit_price fractional',     {'unit_price': 0.0001}),
    ('compare_at_unit_price',     {'compare_at_unit_price': 1}),
    ('both price fields',         {'unit_price': 2, 'compare_at_unit_price': 3}),
]
inj_fail = []
for label, payload in INJECTIONS:
    si, di = call('POST', f'/store/carts/{cid23}/line-items',
                  dict({'offer_id': o1['id'], 'quantity': 1}, **payload), tok=tok)
    if si < 400:
        inj_fail.append(f"{label} accepted (http={si})")
stored_prices = sql(f"select coalesce(string_agg(distinct unit_price::text,','),'none') "
                    f"from cart_line_item where cart_id='{cid23}' and deleted_at is null")
check('23 buyer cannot set its own price (7 shapes)',
      not inj_fail and stored_prices == 'none',
      f"refused={len(INJECTIONS)-len(inj_fail)}/{len(INJECTIONS)} stored={stored_prices}"
      + (f" LEAKED: {inj_fail[:2]}" if inj_fail else ""))

# 24. A seller may only write prices their own SellerOffer owns. Passing another
# offer's price id must be refused, or one seller could rewrite another's price.
tok24 = call('POST', '/auth/member/emailpass',
             {'email': 'kickz@mercur.dev', 'password': 'supersecret'})[1].get('token')
own = sql("""select pr.value||'|'||p.id from price p
   join price_rule pr on pr.price_id=p.id and pr.attribute='offer_id' and pr.deleted_at is null
   join offer o on o.id=pr.value and o.deleted_at is null and o.seller_id='sel_01M1GV4KV5QM5D35G686H1PSCV'
  where p.deleted_at is null and p.price_list_id is null limit 1""")
foreign_price = sql("""select p.id from price p
   join price_rule pr on pr.price_id=p.id and pr.attribute='offer_id' and pr.deleted_at is null
   join offer o on o.id=pr.value and o.deleted_at is null and o.seller_id<>'sel_01M1GV4KV5QM5D35G686H1PSCV'
  where p.deleted_at is null and p.price_list_id is null limit 1""")
if own and foreign_price and tok24:
    my_offer = own.split('|')[0]
    s24, d24 = call('POST', f'/vendor/offers/{my_offer}',
                    {'prices': [{'id': foreign_price, 'amount': 1, 'currency_code': 'php'}]},
                    tok=tok24, sid='sel_01M1GV4KV5QM5D35G686H1PSCV')
    still = sql(f"select amount::text from price where id='{foreign_price}' and deleted_at is null")
    check('24 a seller cannot write another offer\'s price', s24 >= 400 and still not in ('1', '1.00'),
          f"http={s24} foreign_price_now={still}")
else:
    check('24 a seller cannot write another offer\'s price', False, 'fixture unavailable')

print()
print(f"RESULT: {sum(results)}/{len(results)} passed")
