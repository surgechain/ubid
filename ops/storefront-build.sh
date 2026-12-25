#!/usr/bin/env bash
# The ONLY supported way to build the uBid storefront.
#
# Three things have gone wrong on this host, and this script exists for each:
#
#   1. `next build` hung indefinitely at startup — no CPU, no output past
#      "Environments: .env" — and only ran with telemetry disabled. Set here, so
#      nobody has to remember.
#   2. A build REGENERATES .next/standalone from scratch and does NOT carry
#      .next/static or public/ into it. A build that is interrupted (or stalls,
#      as above) therefore leaves the live bundle already destroyed. The running
#      service survives only on open file handles and will NOT boot again.
#   3. The styling was lost once exactly this way.
#
# So: back the bundle up FIRST, build, assemble, verify, and restore the backup
# if any step fails. The service is never restarted by this script.
set -euo pipefail

APP="/home/administrator/mercur/apps/storefront"
OPS="/home/administrator/mercur/ops"
BACKUPS="/home/administrator/ubid-storefront-backups"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
BACKUP="$BACKUPS/standalone-$STAMP"

mkdir -p "$BACKUPS"

# --- free space ------------------------------------------------------------
# The bundle is ~215 MB. Refuse rather than fill the disk of a shared host.
free_mb="$(df -Pm / | awk 'NR==2{print $4}')"
if [ "$free_mb" -lt 2048 ]; then
  echo "ERROR: only ${free_mb} MB free on /. Refusing to build." >&2
  exit 1
fi

# --- back up the live bundle ----------------------------------------------
if [ -f "$APP/.next/standalone/apps/storefront/server.js" ]; then
  echo "Backing up the live bundle to $BACKUP ..."
  cp -a "$APP/.next/standalone" "$BACKUP"
  echo "$(date -u +%FT%TZ) backup of a WORKING bundle" > "$BACKUP/.ubid-backup-note"
  echo "Backup complete."
else
  echo "WARNING: no server.js in the live bundle — there is nothing to back up."
  echo "         A failure here cannot be rolled back to a working storefront."
  BACKUP=""
fi

restore() {
  if [ -n "$BACKUP" ] && [ -d "$BACKUP" ]; then
    echo "FAILED. Restoring the previous bundle from $BACKUP ..." >&2
    rm -rf "$APP/.next/standalone"
    cp -a "$BACKUP" "$APP/.next/standalone"
    echo "Restored. The live service is unchanged; no restart is needed." >&2
  else
    echo "FAILED, and there is no backup to restore." >&2
  fi
  exit 1
}
trap restore ERR

# --- build -----------------------------------------------------------------
# NEXT_TELEMETRY_DISABLED is load-bearing here, not hygiene. See note 1 above.
cd "$APP"
echo "Building (telemetry disabled) ..."
NEXT_TELEMETRY_DISABLED=1 nice -n 15 bunx next build

# --- assemble and verify ---------------------------------------------------
bash "$OPS/storefront-deploy.sh"
bash "$OPS/storefront-verify.sh"

trap - ERR
echo
echo "BUILD OK. Backup of the previous bundle: ${BACKUP:-none}"
echo "Restart when ready:  sudo systemctl restart mercur-storefront"
echo "Roll back instead:   bash $OPS/storefront-rollback.sh ${BACKUP:-<backup-dir>}"
