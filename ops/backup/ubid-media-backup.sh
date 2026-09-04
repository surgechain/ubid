#!/usr/bin/env bash
# Encrypted, off-box-ready backup of uBid's persistent (uploaded) media.
#
#   ops/backup/ubid-media-backup.sh              # write the encrypted artifact
#   ops/backup/ubid-media-backup.sh <user@host>  # ...and copy it there, then re-hash
#
# WHAT COUNTS AS PERSISTENT MEDIA
# The API runs @medusajs/medusa/file-local, so every admin/vendor/storefront
# upload lands in the repo's ./static and is served at /static (and /dist via an
# nginx rewrite). That directory is the ONLY non-reproducible media on the box:
#   - apps/storefront/public   is source, tracked in git, in the bundle already
#   - node_modules .next .medusa dist .turbo   are all rebuildable, excluded
#   - logs, screenshots, scratch scripts       are not marketplace state
#
# Today ./static happens to be committed, so the bundle already carries it. That
# is luck, not a guarantee: the next upload through the panel is untracked and
# would die with the disk. This script does not care whether git happens to hold
# a file -- it backs up what the app actually serves.
#
# Piped straight into gpg through a fifo: the plaintext tar never touches disk.
# Encrypted to the preservation key, whose private half lives OFF this machine.
set -euo pipefail

RECIPIENT="${UBID_BACKUP_KEY:-ubid-backup@surgechain.local}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT="${UBID_BACKUP_DIR:-$HOME/ubid-preservation}/media"
STAMP="${UBID_BACKUP_STAMP:-$(date -u +%Y%m%dT%H%M%SZ)}"
MEDIA_DIR="${UBID_MEDIA_DIR:-static}"

gpg --list-keys "$RECIPIENT" >/dev/null 2>&1 || {
  echo "FATAL: no public key for $RECIPIENT -- refusing to write an unencrypted backup." >&2
  exit 1; }

cd "$REPO"
[ -d "$MEDIA_DIR" ] || { echo "FATAL: $REPO/$MEDIA_DIR does not exist." >&2; exit 1; }

mkdir -p "$OUT"; chmod 700 "$OUT"
MAN="$OUT/ubid-media-${STAMP}.manifest"
DEST="$OUT/ubid-media-${STAMP}.tar.gz.gpg"
TMPD="$(mktemp -d)"; trap "rm -rf $TMPD" EXIT

# Per-file inventory first: this is what a restore is checked against.
find "$MEDIA_DIR" -type f -print0 | sort -z \
  | xargs -0 sha256sum > "$TMPD/files.sha256"
FILES=$(wc -l < "$TMPD/files.sha256")
BYTES=$(find "$MEDIA_DIR" -type f -printf '%s\n' | awk '{s+=$1} END {print s+0}')
UNTRACKED=$(git ls-files --others --exclude-standard -- "$MEDIA_DIR" | wc -l)

echo "==> ${MEDIA_DIR}: ${FILES} files, ${BYTES} bytes, ${UNTRACKED} of them untracked by git"

fifo="$TMPD/fifo"; mkfifo "$fifo"
gpg --batch --yes --trust-model always \
    --recipient "$RECIPIENT" --encrypt --output "$DEST" < "$fifo" &
gpid=$!
tar -czf - --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner "$MEDIA_DIR" \
  | tee "$fifo" | sha256sum | cut -d' ' -f1 > "$TMPD/plain.sha"
wait "$gpid"

{
  printf "%s  plaintext-sha256   %s.tar.gz\n" "$(cat "$TMPD/plain.sha")" "$MEDIA_DIR"
  printf "%s  ciphertext-sha256  %s\n" "$(sha256sum "$DEST" | cut -d' ' -f1)" "$(basename "$DEST")"
  echo "-- uBid persistent media backup"
  echo "-- taken:     ${STAMP}"
  echo "-- host:      $(hostname) ($(hostname -I | awk '{print $1}'))"
  echo "-- git head:  $(git rev-parse HEAD)"
  echo "-- source:    ${REPO}/${MEDIA_DIR}"
  echo "-- files:     ${FILES}"
  echo "-- bytes:     ${BYTES}"
  echo "-- untracked: ${UNTRACKED}   (files git does NOT hold; these exist only here)"
  echo "-- enc key:   $(gpg --fingerprint --with-colons "$RECIPIENT" | awk -F: '/^fpr/{print $10; exit}')"
  echo "-- per-file inventory follows; a restore must reproduce every line --"
  cat "$TMPD/files.sha256"
} > "$MAN"
sha256sum "$MAN" > "${MAN}.sha256"

head -12 "$MAN"; echo "   ... (${FILES} inventory lines)"; ls -la "$OUT"

if [ "${1:-}" != "" ]; then
  D="$1"
  echo "==> copying off-box to ${D}"
  ssh "$D" "mkdir -p ubid-preservation/media"
  scp "$DEST" "$MAN" "${MAN}.sha256" "${D}:ubid-preservation/media/"
  echo "==> re-hashing at the destination"
  ssh "$D" "cd ubid-preservation/media && sha256sum $(basename "$DEST")"
fi
