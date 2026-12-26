"""Point the seeded products at uBid's own copies of their images.

The 50 seeded products carried image URLs on
`cdn.jsdelivr.net/gh/mercurjs/mercur@main/static/*.png`. Every shopper's
browser fetched another project's name, and so did the og:image and
twitter:image of every product page — the URL that appears whenever someone
shares a uBid link. It also made the catalogue's pictures depend on a branch
of a GitHub repo nobody here controls.

The files are now served from `/seed/<name>.webp` by the storefront itself
(`ops/catalogue/fetch-seed-images.py` produces them). This rewrites the
products to match, through the Admin API — no SQL write, no restart.

Only URLs on the upstream host are touched. Anything already local, and every
field other than the images, is left exactly as it is.

  --dry-run   report what would change and write the before snapshot
  --apply     perform the change
"""
import json, urllib.request, urllib.error, sys, os, datetime, subprocess

BASE = "http://localhost:9000"
UPSTREAM_MARK = "mercur"
LOCAL_PREFIX = "/seed/"
ROOT = os.path.dirname(os.path.abspath(__file__))
SNAP = os.path.join(ROOT, "snapshots")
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


def affected_product_ids():
    query = ("SELECT DISTINCT p.id FROM product p "
             "LEFT JOIN product_image pi ON pi.product_id = p.id "
             "LEFT JOIN image i ON i.id = pi.image_id "
             "WHERE p.deleted_at IS NULL "
             "AND (p.thumbnail ILIKE '%mercur%' OR i.url ILIKE '%mercur%')")
    result = subprocess.run(
        ["psql", "-h", "localhost", "-U", "mercur", "-d", "mercur", "-tAc", query],
        capture_output=True, text=True,
        env={"PGPASSWORD": open("/home/administrator/.mercur_dbpass").read().strip(),
             "PATH": "/usr/bin:/bin"})
    ids = [r.strip() for r in result.stdout.split("\n") if r.strip()]
    if not ids:
        # product_image may not be the join table on this schema; fall back to
        # thumbnails alone rather than guessing, and say so.
        query2 = ("SELECT id FROM product WHERE deleted_at IS NULL "
                  "AND thumbnail ILIKE '%mercur%'")
        result = subprocess.run(
            ["psql", "-h", "localhost", "-U", "mercur", "-d", "mercur", "-tAc", query2],
            capture_output=True, text=True,
            env={"PGPASSWORD": open("/home/administrator/.mercur_dbpass").read().strip(),
                 "PATH": "/usr/bin:/bin"})
        ids = [r.strip() for r in result.stdout.split("\n") if r.strip()]
        print("note: matched on thumbnail only (%d products)" % len(ids))
    return ids


def localise(url):
    """Upstream PNG -> our webp. Anything else is returned untouched."""
    if not url or UPSTREAM_MARK not in url.lower():
        return url
    name = url.rsplit("/", 1)[-1].split("?")[0]
    stem = name.rsplit(".", 1)[0]
    return LOCAL_PREFIX + stem + ".webp"


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "--dry-run"
    if mode not in ("--dry-run", "--apply"):
        sys.exit("usage: localise-product-images.py [--dry-run|--apply]")

    os.makedirs(SNAP, exist_ok=True)
    served = os.path.join(ROOT, "..", "..", "apps", "storefront", "public", "seed")
    have = {f for f in os.listdir(served)} if os.path.isdir(served) else set()
    token = admin_token()
    ids = affected_product_ids()
    print("products still pointing upstream: %d" % len(ids))

    before, plan, missing = [], [], set()
    for pid in ids:
        status, data = call("GET",
                            "/admin/products/%s?fields=id,title,thumbnail,*images" % pid,
                            token=token)
        if status != 200:
            sys.exit("product read failed for %s: HTTP %s" % (pid, status))
        product = data["product"]
        images = [i.get("url") for i in product.get("images") or []]
        before.append({"id": product["id"], "title": product["title"],
                       "thumbnail": product.get("thumbnail"), "images": images})

        new_thumb = localise(product.get("thumbnail"))
        new_images = [localise(u) for u in images]
        for url in [new_thumb] + new_images:
            if url and url.startswith(LOCAL_PREFIX) and url[len(LOCAL_PREFIX):] not in have:
                missing.add(url)
        if new_thumb != product.get("thumbnail") or new_images != images:
            plan.append({"id": product["id"], "title": product["title"],
                         "thumbnail": new_thumb, "images": new_images})

    path_before = os.path.join(SNAP, "images-before-%s.json" % STAMP)
    json.dump(before, open(path_before, "w"), indent=1)
    print("before snapshot: %s (%d products)" % (path_before, len(before)))

    if missing:
        print("\nREFUSING: %d target files are not on disk — a product would get a "
              "broken image:" % len(missing))
        for m in sorted(missing)[:10]:
            print("  " + m)
        sys.exit(1)

    print("products to rewrite: %d" % len(plan))
    if mode == "--dry-run":
        for p in plan[:3]:
            print("  %s %s\n     thumb -> %s\n     images -> %s"
                  % (p["id"], p["title"], p["thumbnail"], p["images"]))
        print("  ... re-run with --apply")
        return

    path_reverse = os.path.join(SNAP, "images-reverse-%s.py" % STAMP)
    with open(path_reverse, "w") as fh:
        fh.write('"""Put the product images back exactly as '
                 'images-before-%s.json recorded them.\n\n'
                 'Admin API, no SQL. Run with --apply."""\n' % STAMP)
        fh.write("exec(open(%r).read())\n" % os.path.join(ROOT, "images-reverse-lib.py"))
        fh.write("restore_images(%r)\n" % path_before)
    print("reverse script:  %s" % path_reverse)

    applied, failed = 0, []
    for p in plan:
        status, data = call("POST", "/admin/products/%s" % p["id"],
                            {"thumbnail": p["thumbnail"],
                             "images": [{"url": u} for u in p["images"]]},
                            token=token)
        if status == 200:
            applied += 1
        else:
            failed.append("%s %s -> HTTP %s %s" % (p["id"], p["title"], status,
                                                   str(data)[:200]))
    print("applied: %d / %d" % (applied, len(plan)))
    for f in failed:
        print("  FAILED " + f)

    after = []
    for p in plan:
        status, data = call("GET",
                            "/admin/products/%s?fields=id,title,thumbnail,*images" % p["id"],
                            token=token)
        product = data.get("product", {})
        after.append({"id": p["id"], "title": product.get("title"),
                      "thumbnail": product.get("thumbnail"),
                      "images": [i.get("url") for i in product.get("images") or []]})
    path_after = os.path.join(SNAP, "images-after-%s.json" % STAMP)
    json.dump(after, open(path_after, "w"), indent=1)
    print("after snapshot:  %s" % path_after)
    if failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
