"""Re-file the 65 confidently mis-filed products from
docs/ubid/MISFILED-CATEGORIES-20261226.md.

Goes through the Medusa Admin API, the same path ADR-003 used, so Medusa keeps
its materialized category paths consistent. No SQL writes, no code change, no
service restart.

Only the ONE wrong link named in the report is replaced per product. Every
other category link the product holds is preserved — several demo products
carry a redundant `Fashion` root link that the report deliberately leaves
alone, and dropping it here would be an unreviewed change.

  --dry-run   show what would change and write the before snapshot only
  --apply     perform the change

Snapshots and a reverse script are written to ops/catalogue/snapshots/.
"""
import json, urllib.request, urllib.error, sys, os, datetime

BASE = "http://localhost:9000"
ROOT = os.path.dirname(os.path.abspath(__file__))
SNAP = os.path.join(ROOT, "snapshots")
REPORT = os.path.join(ROOT, "..", "..", "docs", "ubid",
                     "MISFILED-CATEGORIES-20261226.md")
STAMP = datetime.datetime.utcnow().strftime("%Y%m%d-%H%M%S")


def call(method, path, body=None, token=None):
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


def admin_token():
    creds = dict(l.split("=", 1)
                 for l in open("/home/administrator/.mercur_admin").read().split()
                 if "=" in l)
    status, data = call("POST", "/auth/user/emailpass",
                        {"email": creds["ADMIN_EMAIL"],
                         "password": creds["ADMIN_PASSWORD"]})
    token = data.get("token")
    if not token:
        sys.exit("admin auth failed: HTTP %s" % status)
    return token


def parse_report():
    """The 65 rows under the '2. Confidently mis-filed' heading only.

    Section 3 holds 11 uncertain rows the owner has explicitly excluded, so the
    slice stops at that heading rather than reading every table in the file.
    """
    lines = open(REPORT, encoding="utf-8").read().split("\n")
    start = next(i for i, l in enumerate(lines) if l.startswith("## 2. Confidently mis-filed"))
    end = next(i for i, l in enumerate(lines) if l.startswith("## 3. Uncertain"))
    rows = []
    for line in lines[start:end]:
        if line.startswith("| `prod_"):
            cells = [c.strip().strip("`") for c in line.strip("|").split("|")]
            rows.append({"id": cells[0], "title": cells[1],
                         "from": cells[2], "to": cells[3], "why": cells[4]})
    return rows


def category_paths(token):
    """full path -> category, and id -> full path."""
    status, data = call(
        "GET",
        "/admin/product-categories?limit=500&fields=id,name,handle,parent_category_id",
        token=token)
    if status != 200:
        sys.exit("could not read categories: HTTP %s" % status)
    cats = {c["id"]: c for c in data["product_categories"]}

    def path_of(cid, seen=None):
        seen = seen or set()
        if cid in seen or cid not in cats:
            return None
        seen.add(cid)
        node = cats[cid]
        parent = node.get("parent_category_id")
        if not parent:
            return node["name"]
        above = path_of(parent, seen)
        return "%s > %s" % (above, node["name"]) if above else node["name"]

    by_path, by_id = {}, {}
    for cid in cats:
        p = path_of(cid)
        if p:
            by_path[p] = cats[cid]
            by_id[cid] = p
    return by_path, by_id


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "--dry-run"
    if mode not in ("--dry-run", "--apply"):
        sys.exit("usage: apply-category-corrections.py [--dry-run|--apply]")

    os.makedirs(SNAP, exist_ok=True)
    token = admin_token()
    by_path, by_id = category_paths(token)
    rows = parse_report()
    print("rows read from the report: %d (expected 65)" % len(rows))
    if len(rows) != 65:
        sys.exit("refusing to run: the report no longer holds exactly 65 confident rows")

    before, plan, problems = [], [], []

    for row in rows:
        status, data = call("GET",
                            "/admin/products/%s?fields=id,title,*categories" % row["id"],
                            token=token)
        if status != 200:
            problems.append("%s: product read failed HTTP %s" % (row["id"], status))
            continue
        product = data["product"]
        current_ids = [c["id"] for c in product.get("categories") or []]
        current_paths = [by_id.get(i, i) for i in current_ids]
        before.append({"id": product["id"], "title": product["title"],
                       "category_ids": current_ids, "category_paths": current_paths})

        source = by_path.get(row["from"])
        target = by_path.get(row["to"])
        if not source:
            problems.append("%s: current category %r not in the tree" % (row["id"], row["from"]))
            continue
        if not target:
            problems.append("%s: proposed category %r not in the tree" % (row["id"], row["to"]))
            continue
        if source["id"] not in current_ids:
            problems.append("%s (%s): no longer filed under %r — report is stale"
                            % (row["id"], product["title"], row["from"]))
            continue

        new_ids = [i for i in current_ids if i != source["id"]]
        if target["id"] not in new_ids:
            new_ids.append(target["id"])
        plan.append({"id": product["id"], "title": product["title"],
                     "from": row["from"], "to": row["to"],
                     "before_ids": current_ids, "after_ids": new_ids})

    path_before = os.path.join(SNAP, "before-%s.json" % STAMP)
    json.dump(before, open(path_before, "w"), indent=1)
    print("before snapshot: %s  (%d products)" % (path_before, len(before)))

    if problems:
        print("\nPROBLEMS (%d) — nothing applied:" % len(problems))
        for p in problems:
            print("  " + p)
        sys.exit(1)

    print("planned changes: %d" % len(plan))
    if mode == "--dry-run":
        for p in plan[:5]:
            print("  %s  %s\n      %s  ->  %s" % (p["id"], p["title"], p["from"], p["to"]))
        print("  ... (%d total). Re-run with --apply to perform them." % len(plan))
        return

    # ---- reverse script, written BEFORE anything changes --------------------
    path_reverse = os.path.join(SNAP, "reverse-%s.py" % STAMP)
    with open(path_reverse, "w") as fh:
        fh.write('"""Put the category links back exactly as before-%s.json '
                 'recorded them.\n\n'
                 'Goes through the Admin API, same as the change it undoes. No SQL.\n'
                 'Run it with --apply; without that it only prints what it would do.\n'
                 '"""\n' % STAMP)
        fh.write("exec(open(%r).read())\n" % os.path.join(ROOT, "reverse-lib.py"))
        fh.write("restore(%r)\n" % path_before)
    print("reverse script:  %s" % path_reverse)

    applied, failed = 0, []
    for p in plan:
        status, data = call("POST", "/admin/products/%s" % p["id"],
                            {"categories": [{"id": i} for i in p["after_ids"]]},
                            token=token)
        if status == 200:
            applied += 1
        else:
            failed.append("%s %s -> HTTP %s %s" % (p["id"], p["title"], status,
                                                   str(data)[:160]))
    print("applied: %d / %d" % (applied, len(plan)))
    for f in failed:
        print("  FAILED " + f)

    after = []
    for p in plan:
        status, data = call("GET",
                            "/admin/products/%s?fields=id,title,*categories" % p["id"],
                            token=token)
        product = data.get("product", {})
        ids = [c["id"] for c in product.get("categories") or []]
        after.append({"id": p["id"], "title": p["title"], "category_ids": ids,
                      "category_paths": [by_id.get(i, i) for i in ids]})
    path_after = os.path.join(SNAP, "after-%s.json" % STAMP)
    json.dump(after, open(path_after, "w"), indent=1)
    print("after snapshot:  %s" % path_after)
    if failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
