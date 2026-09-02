import json,urllib.request,urllib.error,time,subprocess
BASE="https://ubid.surgechain.io"
UA='Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36'
PK=open('/home/administrator/mercur/apps/storefront/.env').read().split('NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY=')[1].split('\n')[0].strip()
def call(m,p,b=None,tok=None):
    r=urllib.request.Request(BASE+p,data=json.dumps(b).encode() if b is not None else None,method=m)
    r.add_header('Content-Type','application/json'); r.add_header('User-Agent',UA); r.add_header('x-publishable-api-key',PK)
    if tok: r.add_header('Authorization','Bearer '+tok)
    try:
        with urllib.request.urlopen(r,timeout=90) as x: return x.status,json.loads(x.read() or b'{}')
    except urllib.error.HTTPError as e:
        try: return e.code,json.loads(e.read() or b'{}')
        except Exception: return e.code,{}
def sql(q):
    p=subprocess.run(['psql','-h','localhost','-U','mercur','-d','mercur','-tAc',q],capture_output=True,text=True,
        env={'PGPASSWORD':open('/home/administrator/.mercur_dbpass').read().strip(),'PATH':'/usr/bin:/bin'})
    return p.stdout.strip()
R=[]
def P(n,ok,d=''):
    R.append(ok); print(("  PASS " if ok else "  FAIL ")+n.ljust(52)+str(d)[:70])

EAN='4800000123459'
# --- one canonical variant, two sellers ---
vids=[v for v in sql(f"select distinct v.id from product_variant v join product p on p.id=v.product_id where v.ean='{EAN}' and v.deleted_at is null and p.deleted_at is null").split('\n') if v]
P("both sellers landed on ONE canonical variant", len(vids)==1, f"{len(vids)} variant(s)")
vid=vids[0]
P("that product is live on the storefront", sql(f"select p.status from product p join product_variant v on v.product_id=p.id where v.id='{vid}'")=='published')
rows=[r.split('|') for r in sql(f"""
 select o.id||'|'||s.name||'|'||p.amount||'|'||p.rules_count||'|'||
        (select count(*) from price_rule pr where pr.price_id=p.id and pr.deleted_at is null and pr.attribute='offer_id')
 from offer o join seller s on s.id=o.seller_id
 join offer_offer_pricing_price l on l.offer_id=o.id and l.deleted_at is null
 join price p on p.id=l.price_id and p.currency_code='php' and p.deleted_at is null
 where o.variant_id='{vid}' and o.deleted_at is null order by p.amount""").split('\n') if r]
print("\n  seller offers on the canonical variant:")
for oid,name,amt,rc,orules in rows: print(f"    {name:16} php {amt:>8}  rules_count={rc} offer_id_rules={orules}  {oid[:24]}")
P("two distinct sellers offer it", len({r[1] for r in rows})==2, ", ".join(sorted({r[1] for r in rows})))
P("each price is keyed by offer_id, not region", all(r[4]=='1' for r in rows))
P("rules_count matches live rules (price resolves)", all(r[3]==r[4] for r in rows))

# --- checkout: each seller must be charged their own price ---
ts=int(time.time()); em=f"two{ts}@ubid.test"
s,d=call('POST','/auth/customer/emailpass/register',{'email':em,'password':'TwoPass123!'}); tok=d.get('token')
call('POST','/store/customers',{'email':em,'first_name':'T','last_name':'S'},tok=tok)
s,d=call('POST','/auth/customer/emailpass',{'email':em,'password':'TwoPass123!'}); tok=d.get('token')
s,d=call('GET','/store/regions'); ph=[r for r in d['regions'] if r['currency_code']=='php'][0]
print()
for oid,name,amt,_,_ in rows:
    s,c=call('POST','/store/carts',{'region_id':ph['id'],'email':em},tok=tok)
    cid=c['cart']['id']
    s,d=call('POST',f'/store/carts/{cid}/line-items',{'offer_id':oid,'quantity':1},tok=tok)
    items=(d.get('cart') or {}).get('items') or []
    charged=items[0].get('unit_price') if items else None
    P(f"{name} charged their own price", charged is not None and abs(float(charged)-float(amt))<0.01,
      f"expected php {amt} -> charged {charged}")

# --- one cart holding BOTH sellers ---
s,c=call('POST','/store/carts',{'region_id':ph['id'],'email':em},tok=tok); cid=c['cart']['id']
for oid,_,_,_,_ in rows: s,d=call('POST',f'/store/carts/{cid}/line-items',{'offer_id':oid,'quantity':1},tok=tok)
items=(d.get('cart') or {}).get('items') or []
prices=sorted(str(i.get('unit_price')) for i in items)
expect=sorted(str(float(r[2])) for r in rows)
P("a single cart holds both sellers at their own prices",
  len(items)==2 and [float(x) for x in prices]==[float(x) for x in expect], f"{prices} vs {expect}")
print(f"\nTWO-SELLER RESULT: {sum(R)}/{len(R)} passed")
