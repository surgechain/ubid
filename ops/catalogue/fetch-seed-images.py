"""Re-create apps/storefront/public/seed/ from the upstream seed images.

The 50 seeded products shipped with their images hot-linked from
`cdn.jsdelivr.net/gh/mercurjs/mercur@main/static/*.png`. That put another
project's name in front of shoppers — in every <img> src, and in the og:image
and twitter:image of every product page, which is the URL that shows up when
someone shares a uBid link. It also left the catalogue's pictures depending on
a branch of someone else's GitHub repo.

This downloads them once and converts them to webp, the same thing
seed-demo-storefront.ts does for the demo catalogue. The output is derived, not
source, so it is gitignored and this script is what reproduces it.

Run from the repo root:  python3 -I ops/catalogue/fetch-seed-images.py
"""
import os
import sys
import urllib.request

from PIL import Image

UPSTREAM = "https://cdn.jsdelivr.net/gh/mercurjs/mercur@main/static/"
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                   "..", "..", "apps", "storefront", "public", "seed")
# Product cards and a gallery, never a poster.
MAX_EDGE = 1200
QUALITY = 82


def names_from_db():
    """The file names the catalogue still refers to.

    Read from the database rather than hardcoded, so this stays correct if the
    seed set changes. Falls back to whatever is already on disk when the
    database cannot be reached, which is enough to re-convert.
    """
    import subprocess
    password_file = "/home/administrator/.mercur_dbpass"
    if not os.path.exists(password_file):
        return []
    query = ("SELECT DISTINCT regexp_replace(url, '^.*/', '') FROM image "
             "WHERE url ILIKE '%mercur%' "
             "UNION SELECT DISTINCT regexp_replace(thumbnail, '^.*/', '') "
             "FROM product WHERE thumbnail ILIKE '%mercur%'")
    result = subprocess.run(
        ["psql", "-h", "localhost", "-U", "mercur", "-d", "mercur", "-tAc", query],
        capture_output=True, text=True,
        env={"PGPASSWORD": open(password_file).read().strip(), "PATH": "/usr/bin:/bin"})
    return [n.strip() for n in result.stdout.split("\n") if n.strip()]


def main():
    os.makedirs(OUT, exist_ok=True)
    names = names_from_db()
    if not names:
        # Nothing in the database still points upstream — which is the state
        # after the products have been repointed. Re-derive from the webp
        # files already present.
        names = [f[:-5] + ".png" for f in os.listdir(OUT) if f.endswith(".webp")]
    if not names:
        sys.exit("no image names to fetch: pass the catalogue a seed first")

    print("fetching %d images" % len(names))
    written = 0
    for name in sorted(names):
        target = os.path.join(OUT, name.rsplit(".", 1)[0] + ".webp")
        if os.path.exists(target) and os.path.getsize(target) > 0:
            continue
        tmp = target + ".part"
        request = urllib.request.Request(
            UPSTREAM + name,
            headers={"User-Agent": "ubid-storefront-image-localiser"})
        with urllib.request.urlopen(request, timeout=60) as response:
            if response.status != 200:
                sys.exit("HTTP %s for %s" % (response.status, name))
            with open(tmp, "wb") as fh:
                fh.write(response.read())

        image = Image.open(tmp)
        image = image.convert("RGBA" if image.mode in ("RGBA", "LA", "P") else "RGB")
        image.thumbnail((MAX_EDGE, MAX_EDGE), Image.LANCZOS)
        image.save(target, "WEBP", quality=QUALITY, method=6)
        os.remove(tmp)
        written += 1

    total = sum(os.path.getsize(os.path.join(OUT, f)) for f in os.listdir(OUT))
    print("wrote %d new, %d files on disk, %.1f MB" %
          (written, len(os.listdir(OUT)), total / 1e6))


if __name__ == "__main__":
    main()
