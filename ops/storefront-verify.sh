#!/usr/bin/env bash
# F-29 · Refuse to serve an unstyled storefront.
#
# `next build` regenerates .next/standalone from scratch and does NOT carry
# static/ or public/ into it — ops/storefront-deploy.sh does. So ANY build that
# runs after a deploy silently discards the assets, and the next restart serves
# correct HTML referencing stylesheets that 404. The page still returns 200, so
# nothing alerts: it just renders as plain unstyled HTML.
#
# That is exactly what happened on 2026-12-25 05:23:38, when a repo-wide
# `bun run build` re-ran the storefront build. The live process kept serving the
# assets only because it held the deleted directory open (/proc/<pid>/cwd showed
# "(deleted)"), which hid the fault until a restart would have exposed it.
#
# Run as ExecStartPre: the service fails to start rather than starting broken.
set -euo pipefail

OUT="/home/administrator/mercur/apps/storefront/.next/standalone/apps/storefront"
fail() { echo "storefront-verify: $1" >&2; exit 1; }

[ -f "$OUT/server.js" ]      || fail "server.js missing at $OUT — build output moved or absent"
[ -d "$OUT/.next/static" ]   || fail ".next/static missing — a build ran after the deploy; re-run ops/storefront-deploy.sh"
[ -d "$OUT/public" ]         || fail "public/ missing — re-run ops/storefront-deploy.sh"
[ -f "$OUT/.env" ]           || fail ".env missing — re-run ops/storefront-deploy.sh"

# A stylesheet must actually exist, not merely the directory holding it.
css_count=$(find "$OUT/.next/static" -name '*.css' -type f 2>/dev/null | wc -l)
[ "$css_count" -gt 0 ] || fail ".next/static contains no CSS — the bundle would render unstyled"

# The served HTML references BUILD_ID-scoped chunks; a static dir from a
# different build 404s every asset while still returning a 200 page.
built="$(cat "$OUT/.next/BUILD_ID" 2>/dev/null || true)"
source_id="$(cat /home/administrator/mercur/apps/storefront/.next/BUILD_ID 2>/dev/null || true)"
[ -n "$built" ] || fail "BUILD_ID missing from the bundle"
if [ -n "$source_id" ] && [ "$built" != "$source_id" ]; then
  fail "BUILD_ID mismatch: bundle=$built source=$source_id — re-run ops/storefront-deploy.sh"
fi

echo "storefront-verify: OK (build $built, $css_count css files)"
