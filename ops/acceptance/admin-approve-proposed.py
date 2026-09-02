import json,urllib.request,urllib.error,subprocess
BASE="https://ubid.surgechain.io"
UA='Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36'
def call(m,p,b=None,tok=None):
    r=urllib.request.Request(BASE+p,data=json.dumps(b).encode() if b is not None else None,method=m)
    r.add_header('Content-Type','application/json'); r.add_header('User-Agent',UA)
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
kv=dict(l.split('=',1) for l in open('/home/administrator/.mercur_admin').read().split() if '=' in l)
creds=[kv['ADMIN_EMAIL'],kv['ADMIN_PASSWORD']]
s,d=call('POST','/auth/user/emailpass',{'email':creds[0],'password':creds[1]})
tok=d.get('token'); print("admin auth:",s)
ids=[i for i in sql("select id from product where status='proposed' and deleted_at is null").split('\n') if i]
print(f"proposed products awaiting approval: {len(ids)}")
ok=0
for pid in ids:
    s,d=call('POST',f'/admin/products/{pid}/confirm',{},tok=tok)
    if s in (200,201): ok+=1
    else: print("  confirm failed",pid,s,str(d)[:120])
print(f"approved through the admin route: {ok}/{len(ids)}")
print("still proposed:", sql("select count(*) from product where status='proposed' and deleted_at is null"))
