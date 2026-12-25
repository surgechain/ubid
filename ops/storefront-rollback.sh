#!/usr/bin/env bash
# Put a known-good storefront bundle back and restart the service.
#
#   bash ops/storefront-rollback.sh /home/administrator/ubid-storefront-backups/standalone-<stamp>
#
# With no argument it uses the most recent backup. It verifies the bundle BEFORE
# swapping it in, so a broken backup cannot replace a working one.
set -euo pipefail

APP="/home/administrator/mercur/apps/storefront"
BACKUPS="/home/administrator/ubid-storefront-backups"
SRC="${1:-$(ls -1d "$BACKUPS"/standalone-* 2>/dev/null | tail -1)}"

[ -n "$SRC" ] && [ -d "$SRC" ] || { echo "ERROR: no backup at '${SRC:-<none>}'." >&2; exit 1; }
[ -f "$SRC/apps/storefront/server.js" ] || { echo "ERROR: $SRC has no server.js — it is not a usable bundle." >&2; exit 1; }
[ -d "$SRC/apps/storefront/.next/static" ] || { echo "ERROR: $SRC has no .next/static — restoring it would serve unstyled pages." >&2; exit 1; }

echo "Rolling back to $SRC"
rm -rf "$APP/.next/standalone"
cp -a "$SRC" "$APP/.next/standalone"
bash /home/administrator/mercur/ops/storefront-verify.sh
echo
echo "Bundle restored. Restart to serve it:  sudo systemctl restart mercur-storefront"
