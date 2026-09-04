#!/usr/bin/env bash
# Make a verified off-box-ready bundle of the whole uBid repository.
#
#   ops/backup/ubid-backup.sh              # write the bundle and hash it
#   ops/backup/ubid-backup.sh <user@host>  # ...and copy it there, then re-hash
#
# A bundle carries every ref and every object, so a clone from it reproduces the
# repository exactly. It does NOT carry untracked files (.env), the database, or
# uploaded media -- see docs/ubid/PRESERVATION.md.
#
# This script never pushes anywhere and never deletes anything.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT="${UBID_BACKUP_DIR:-$HOME/ubid-preservation}"
cd "$REPO"

if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "WARNING: working tree is dirty; uncommitted work is NOT in the bundle." >&2
  git status --short >&2
fi

TIP="$(git rev-parse --short=8 HEAD)"
mkdir -p "$OUT"
B="$OUT/ubid-mercur-${TIP}.bundle"

echo "==> bundling all refs at ${TIP}"
git bundle create "$B" --all

echo "==> verifying"
git bundle verify "$B" | tail -1

sha256sum "$B" | tee "${B}.sha256"
echo "==> $(stat -c%s "$B") bytes  ->  $B"

if [ "${1:-}" != "" ]; then
  DEST="$1"
  echo "==> copying off-box to ${DEST}"
  scp "$B" "${B}.sha256" "${DEST}:"
  echo "==> re-hashing at the destination"
  ssh "$DEST" "sha256sum \$(basename '$B')"
  echo "    (compare with the hash above; they must match)"
fi

cat <<TXT

Restore, from any machine that has the bundle:

    git clone ubid-mercur-${TIP}.bundle mercur
    cd mercur && git checkout ubid/storefront-v1

A bundle is a snapshot. Re-run this after any commit you care about keeping --
an old bundle looks like a backup and is not one.
TXT
