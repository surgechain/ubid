"""Restore product category links from a before-snapshot, through the Admin API.

Kept separate so a generated reverse script stays a two-line file that names
only the snapshot it restores.
"""
import json, sys, urllib.request, urllib.error

BASE = "http://localhost:9000"


def _call(method, path, body=None, token=None):
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(body).encode() if body is not None else None,
        method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=90) as res:
            return res.status, json.loads(res.read() or b"{}")
    except urllib.error.HTTPError as err:
        try:
            return err.code, json.loads(err.read() or b"{}")
        except Exception:
            return err.code, {}


def restore(snapshot_path):
    if "--apply" not in sys.argv:
        print("dry run. Pass --apply to restore from %s" % snapshot_path)
    creds = dict(l.split("=", 1)
                 for l in open("/home/administrator/.mercur_admin").read().split()
                 if "=" in l)
    status, data = _call("POST", "/auth/user/emailpass",
                         {"email": creds["ADMIN_EMAIL"],
                          "password": creds["ADMIN_PASSWORD"]})
    token = data.get("token")
    if not token:
        sys.exit("admin auth failed: HTTP %s" % status)

    rows = json.load(open(snapshot_path))
    print("restoring %d products from %s" % (len(rows), snapshot_path))
    if "--apply" not in sys.argv:
        for r in rows[:5]:
            print("  %s %s -> %s" % (r["id"], r["title"], r["category_paths"]))
        return

    ok, bad = 0, []
    for r in rows:
        status, body = _call("POST", "/admin/products/%s" % r["id"],
                             {"categories": [{"id": i} for i in r["category_ids"]]},
                             token=token)
        if status == 200:
            ok += 1
        else:
            bad.append("%s HTTP %s %s" % (r["id"], status, str(body)[:140]))
    print("restored: %d / %d" % (ok, len(rows)))
    for b in bad:
        print("  FAILED " + b)
    if bad:
        sys.exit(1)
