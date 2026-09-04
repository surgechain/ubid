"""
Deal Check V1 acceptance (ADR-006 rev 2).

Drives the real store and vendor APIs. Every assertion is read back from the
database or the API, never from the thing under test reporting on itself.
"""
import json, urllib.request, urllib.error, subprocess, time, sys

BASE = "https://ubid.surgechain.io"
UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36'
PK = [l for l in open('/home/administrator/mercur/apps/storefront/.env')
      if 'NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY' in l][0].split('=', 1)[1].strip()
SA = 'sel_01M1GV4KV5QM5D35G686H1PSCV'

R = []
def P(n, ok, d=''):
    R.append(bool(ok)); print(("  PASS " if ok else "  FAIL ") + n.ljust(56) + str(d)[:64]); sys.stdout.flush()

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
print("DEAL CHECK V1 ACCEPTANCE — ADR-006 rev 2\n")

REGION = sql("select id from region where currency_code='php' limit 1")
row = sql(f"""
with priced as (
  select o.id as offer_id, o.variant_id, p.amount,
         coalesce((select sum(il.stocked_quantity-il.reserved_quantity) from offer_inventory_item oii
            join inventory_level il on il.inventory_item_id=oii.inventory_item_id and il.deleted_at is null
           where oii.offer_id=o.id and oii.deleted_at is null),0) as stock
    from offer o
    join price_rule pr on pr.attribute='offer_id' and pr.value=o.id and pr.deleted_at is null
    join price p on p.id=pr.price_id and p.deleted_at is null and p.currency_code='php' and p.price_list_id is null
   where o.deleted_at is null and o.seller_id='{SA}')
select offer_id||'|'||amount||'|'||variant_id from priced where stock > 100 order by amount desc limit 1""")
OFA, E, VAR = row.split('|'); E = float(E)
FLOOR, ACCEPT = round(E*0.70), round(E*0.88)
print(f"  listing {OFA[:24]}  public ₱{E:,.0f}  (floor ₱{FLOOR:,} accept ₱{ACCEPT:,} — both private)\n")

tokS = call('POST','/auth/member/emailpass',{'email':'kickz@mercur.dev','password':'supersecret'})[1].get('token')
def buyer(tag):
    em = f"dca{tag}{ts}@ubid.test"
    call('POST','/auth/customer/emailpass/register',{'email':em,'password':'DcaPass123!'})
    t = call('POST','/auth/customer/emailpass',{'email':em,'password':'DcaPass123!'})[1].get('token')
    call('POST','/store/customers',{'email':em,'first_name':'D','last_name':tag},tok=t)
    t = call('POST','/auth/customer/emailpass',{'email':em,'password':'DcaPass123!'})[1].get('token')
    return t, em

# ---------------------------------------------------------------- 1. authority
sql(f"delete from ubid_bargaining_mandate where offer_id='{OFA}'")
s, d = call('POST','/vendor/bargaining-mandate',
            {'offer_id':OFA,'floor_amount':FLOOR,'accept_at_or_above':ACCEPT}, tok=tokS, sid=SA)
P("1 a floor can be stored without granting anything", s==200 and d['mandate']['enabled'] is False,
  f"enabled={d.get('mandate',{}).get('enabled')}")
tokA, emA = buyer('a')
s, d = call('POST','/store/deal-check',{'offer_id':OFA,'amount':ACCEPT+1}, tok=tokA)
P("1b a threshold alone authorises no automated act", d.get('outcome')=='NO_DEAL', f"outcome={d.get('outcome')}")
mand_none = sql(f"select authority_mode from ubid_bargaining_mandate where offer_id='{OFA}' and seller_id='{SA}' and status<>'superseded'")
P("1c and the mandate is still ungranted", mand_none=='none', f"authority_mode={mand_none}")

s, d = call('POST','/vendor/bargaining-mandate',{'offer_id':OFA,'enabled':True}, tok=tokS, sid=SA)
P("2 the seller grants authority explicitly", s==200 and d['mandate']['enabled'] is True and d['mandate']['version']==2,
  f"v{d.get('mandate',{}).get('version')} enabled={d.get('mandate',{}).get('enabled')}")
granted = sql(f"select granted_at is not null from ubid_bargaining_mandate where offer_id='{OFA}' and seller_id='{SA}' and status<>'superseded'")
P("2b the grant is stamped", granted=='t', f"granted_at set={granted}")

# ---------------------------------------------------------------- 3. four outcomes
tokB, emB = buyer('b')
s, d = call('POST','/store/deal-check',{'offer_id':OFA,'amount':round(E*0.80)}, tok=tokB)
COUNTER_AMT, COUNTER_ID = d.get('amount'), d.get('price_proposal_id')
P("3 COUNTER — uBid speaks for itself", d.get('outcome')=='COUNTER' and 'seller' not in (d.get('message') or '').lower().replace("seller's terms",""),
  f"{d.get('message')}")
tokC, emC = buyer('c')
s, d2 = call('POST','/store/deal-check',{'offer_id':OFA,'amount':ACCEPT+5}, tok=tokC)
P("3b DEAL — accepted with no seller online", d2.get('outcome')=='DEAL' and bool(d2.get('price_proposal_id')),
  f"{d2.get('message')}")
tokD, emD = buyer('d')
s, d3 = call('POST','/store/deal-check',{'offer_id':OFA,'amount':round(E*1.2)}, tok=tokD)
P("3c ALREADY_BETTER — never accept above the going price",
  d3.get('outcome')=='ALREADY_BETTER' and float(d3.get('amount'))==E, f"{d3.get('message')}")
no_prop = sql(f"select count(*) from ubid_price_proposal where customer_id=(select id from customer where email='{emD}')")
P("3d and it creates no proposal at all", no_prop=='0', f"proposals={no_prop}")

# ---------------------------------------------------------------- 4. the ladder
amounts = [round(E*0.72), round(E*0.78), round(E*0.85)]
counters = []
for i, amt in enumerate(amounts):
    t, _ = buyer(f'l{i}')
    s, r = call('POST','/store/deal-check',{'offer_id':OFA,'amount':amt}, tok=t)
    counters.append(r.get('amount'))
P("4 the counter does not depend on the buyer's amount", len(set(counters))==1,
  f"offers {amounts} -> counters {counters}")
s, prev = call('GET', f'/vendor/bargaining-mandate?offer_id={OFA}', tok=tokS, sid=SA)
ladder = (prev.get('preview') or {}).get('counters') or []
P("4b the ladder converges to the accept threshold, never below the floor",
  bool(ladder) and all(c >= FLOOR for c in ladder) and abs(ladder[-1] - ACCEPT) <= max(1, E*0.011),
  f"ladder={ladder} floor={FLOOR} accept={ACCEPT}")
below = sql(f"""select count(*) from ubid_bargain_decision
   where offer_id='{OFA}' and decision in ('ACCEPT','COUNTER') and output_amount < {FLOOR}""")
P("4c no automated act has ever been below the floor", below=='0', f"acts below floor: {below}")

# ---------------------------------------------------------------- 5. buyer takes the counter, then checks out
s, acc = call('POST', f'/store/price-proposals/{COUNTER_ID}/accept', {}, tok=tokB)
P("5 the buyer takes uBid's price", s==200 and acc['price_proposal']['status']=='ACCEPTED',
  f"http={s} ₱{acc.get('price_proposal',{}).get('amount')}")
def cart_price(tok, em, offer):
    s, c = call('POST','/store/carts',{'region_id':REGION,'email':em}, tok=tok)
    cid = c['cart']['id']
    s2, d2 = call('POST',f'/store/carts/{cid}/line-items',{'offer_id':offer,'quantity':1}, tok=tok)
    items = (d2.get('cart') or {}).get('items') or []
    return cid, (float(items[0]['unit_price']) if items else None)
cartB, priceB = cart_price(tokB, emB, OFA)
P("5b checkout re-derives the negotiated price server-side", priceB==float(COUNTER_AMT),
  f"₱{priceB} (negotiated ₱{COUNTER_AMT})")
tokE, emE = buyer('e')
_, priceE = cart_price(tokE, emE, OFA)
P("5c another buyer still pays the public price", priceE==E, f"₱{priceE} (public ₱{E:,.0f})")
s, inj = call('POST',f'/store/carts/{cartB}/line-items',{'offer_id':OFA,'quantity':1,'unit_price':1}, tok=tokB)
P("5d no buyer-supplied price is trusted, even with an entitlement", s>=400, f"http={s}")

# ---------------------------------------------------------------- 6. mandate versioning
s, d = call('POST','/store/deal-check',{'offer_id':OFA,'amount':round(E*0.75)}, tok=tokE)
pinned_id = d.get('price_proposal_id'); pinned_amt = d.get('amount')
mand_v2 = sql(f"select id from ubid_bargaining_mandate where offer_id='{OFA}' and seller_id='{SA}' and status<>'superseded'")
s, d = call('POST','/vendor/bargaining-mandate',
            {'offer_id':OFA,'floor_amount':round(E*0.95),'accept_at_or_above':round(E*0.97)}, tok=tokS, sid=SA)
P("6 editing a mandate supersedes it rather than mutating it",
  s==200 and d['mandate']['version']==3 and
  sql(f"select status from ubid_bargaining_mandate where id='{mand_v2}'")=='superseded',
  f"v{d.get('mandate',{}).get('version')}, previous superseded")
s, took = call('POST', f'/store/price-proposals/{pinned_id}/accept', {}, tok=tokE)
P("6b an outstanding counter is honoured after the floor is raised",
  s==200 and took['price_proposal']['status']=='ACCEPTED',
  f"http={s} ₱{pinned_amt} still honoured though floor is now ₱{round(E*0.95):,}")

# ---------------------------------------------------------------- 7. pause
call('POST','/vendor/bargaining-mandate',
     {'offer_id':OFA,'floor_amount':FLOOR,'accept_at_or_above':ACCEPT}, tok=tokS, sid=SA)
s, d = call('POST','/vendor/bargaining-mandate/pause',{'offer_id':OFA,'paused':True}, tok=tokS, sid=SA)
tokF, emF = buyer('f')
s, d = call('POST','/store/deal-check',{'offer_id':OFA,'amount':ACCEPT+5}, tok=tokF)
P("7 pausing stops new negotiations", d.get('outcome')=='NO_DEAL', f"outcome={d.get('outcome')}")
_, priceB2 = cart_price(tokB, emB, OFA)
P("7b but an accepted entitlement still prices", priceB2==float(COUNTER_AMT),
  f"₱{priceB2} (accepted ₱{COUNTER_AMT})")
call('POST','/vendor/bargaining-mandate/pause',{'offer_id':OFA,'paused':False}, tok=tokS, sid=SA)

# ---------------------------------------------------------------- 8. promotion precedence
PROMO = round(E*0.75)
sql(f"""insert into price_list (id,title,description,type,status,starts_at,ends_at,rules_count,created_at,updated_at)
        values ('plist_dcflash{ts}','flash','deal-check acceptance','sale','active',
                now()-interval '1 minute', now()+interval '2 hours',0,now(),now())""")
pset = sql(f"""select p.price_set_id from price p join price_rule pr on pr.price_id=p.id
   and pr.attribute='offer_id' and pr.value='{OFA}' and pr.deleted_at is null
  where p.deleted_at is null and p.price_list_id is null limit 1""")
sql(f"""insert into price (id,title,price_set_id,currency_code,amount,raw_amount,rules_count,price_list_id,created_at,updated_at)
        values ('price_dcflash{ts}','flash','{pset}','php',{PROMO},'{{"value":"{PROMO}","precision":20}}'::jsonb,1,'plist_dcflash{ts}',now(),now())""")
sql(f"""insert into price_rule (id,price_id,attribute,value,operator,priority,created_at,updated_at)
        values ('prule_dcflash{ts}','price_dcflash{ts}','offer_id','{OFA}','eq',0,now(),now())""")
tokG, emG = buyer('g')
s, d = call('POST','/store/deal-check',{'offer_id':OFA,'amount':round(E*0.85)}, tok=tokG)
P("8 an offer above a live promotion is not accepted",
  d.get('outcome')=='ALREADY_BETTER' and float(d.get('amount'))==float(PROMO),
  f"{d.get('message')}")
P("8b the buyer is pointed at the better price, not charged more",
  float(d.get('effective_price'))==float(PROMO), f"effective ₱{d.get('effective_price')} promo ₱{PROMO:,}")
sql(f"delete from price_rule where id='prule_dcflash{ts}'")
sql(f"delete from price where id='price_dcflash{ts}'")
sql(f"delete from price_list where id='plist_dcflash{ts}'")

# ---------------------------------------------------------------- 9. isolation and audit
s, d = call('POST','/vendor/bargaining-mandate',{'offer_id':OFA,'enabled':False},
            tok=call('POST','/auth/member/emailpass',{'email':'peakpace@mercur.dev','password':'supersecret'})[1].get('token'),
            sid='sel_01M1GV4PHTDSMSF4K1RSJM0K79')
stray = sql(f"""select count(*) from ubid_bargaining_mandate
   where offer_id='{OFA}' and seller_id<>'{SA}'""")
mine = sql(f"""select authority_mode from ubid_bargaining_mandate
   where offer_id='{OFA}' and seller_id='{SA}' and status<>'superseded'""")
P("9 another seller cannot configure this listing at all", s>=400 and stray=='0',
  f"http={s} stray mandates={stray}")
P("9a and this seller's own mandate is untouched", mine!='none', f"authority_mode={mine}")
leak = json.dumps(d3) + json.dumps(d2)
P("9b no buyer response ever contains the floor or threshold",
  str(FLOOR) not in leak and str(ACCEPT) not in leak and 'floor' not in leak.lower(), "no policy in buyer payloads")
cited = sql(f"""select count(*) from ubid_bargain_decision
   where offer_id='{OFA}' and decision in ('ACCEPT','COUNTER') and mandate_id is null""")
P("10 every automated act cites a mandate version", cited=='0', f"acts without a mandate: {cited}")
replay = sql(f"""select count(*) from ubid_bargain_decision
   where offer_id='{OFA}' and (inputs->>'E') is null""")
P("10b every decision records the inputs needed to replay it", replay=='0', f"decisions missing inputs: {replay}")
authored = sql(f"""select count(*) from ubid_price_proposal
   where offer_id='{OFA}' and authored_by='ubid_agent' and mandate_id is not null""")
P("10c agent-authored versions are distinguishable from the seller's own", int(authored)>0,
  f"{authored} versions authored by uBid under a mandate")

# This suite's mandates, decisions and entitlements are test data. Remove them so
# a live catalogue is never left carrying negotiated prices from a test run.
sql("""delete from price_rule where price_id in (
         select id from price where price_list_id in (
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
sql("delete from ubid_bargain_decision")
sql("delete from ubid_price_proposal_event")
sql("delete from ubid_price_proposal")
sql(f"delete from ubid_bargaining_mandate where offer_id='{OFA}' or seller_id='{SA}'")

print(f"\nRESULT: {sum(R)}/{len(R)} passed")
