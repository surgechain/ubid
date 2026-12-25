#!/usr/bin/env bash
# F-29 · Assemble a runnable Next.js standalone bundle for the uBid storefront.
#
# `next build` with output:"standalone" deliberately does NOT copy .next/static
# or public/ into the bundle — the deploy step must. Without this the server
# boots and serves every page with no CSS, no JS and no images.
#
# Run after every storefront build, before restarting mercur-storefront.
set -euo pipefail

APP="/home/administrator/mercur/apps/storefront"
OUT="$APP/.next/standalone/apps/storefront"

[ -f "$OUT/server.js" ] || {
  echo "ERROR: $OUT/server.js missing. Run 'bunx next build' in $APP first." >&2
  echo "       If server.js is under .next/standalone/mercur/..., outputFileTracingRoot" >&2
  echo "       is unpinned and a stray lockfile has moved the trace root." >&2
  exit 1
}

cp -r "$APP/.next/static" "$OUT/.next/static"
cp -r "$APP/public"       "$OUT/public"
cp    "$APP/.env"         "$OUT/.env"

echo "Bundle assembled at $OUT"
