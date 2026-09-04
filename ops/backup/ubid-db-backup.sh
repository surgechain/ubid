#!/usr/bin/env bash
# Encrypted, off-box-ready backup of the uBid PostgreSQL database.
#
#   ops/backup/ubid-db-backup.sh              # write encrypted artifacts locally
#   ops/backup/ubid-db-backup.sh <user@host>  # ...and copy them there, then re-hash
#
# The dump is piped straight into gpg through a fifo: the plaintext never touches
# this disk. The sha256 of the PLAINTEXT is recorded alongside the ciphertext
# hash, so a restore site can prove the bytes it decrypted are the bytes that
# were dumped -- not merely that the ciphertext arrived intact.
#
# Encrypted to the preservation key; the private half lives OFF this machine, so
# this script can make a backup it cannot itself read back.
#
# It never drops, never restores, and never writes to the live database.
set -euo pipefail

RECIPIENT="${UBID_BACKUP_KEY:-ubid-backup@surgechain.local}"
OUT="${UBID_BACKUP_DIR:-$HOME/ubid-preservation}/db"
STAMP="${UBID_BACKUP_STAMP:-$(date -u +%Y%m%dT%H%M%SZ)}"
DB=mercur
PGUSER=mercur;  export PGUSER
PGHOST=127.0.0.1; export PGHOST
PGPASSWORD="$(cat "$HOME/.mercur_dbpass")"; export PGPASSWORD

gpg --list-keys "$RECIPIENT" >/dev/null 2>&1 || {
  echo "FATAL: no public key for $RECIPIENT -- refusing to write an unencrypted backup." >&2
  exit 1; }

mkdir -p "$OUT"; chmod 700 "$OUT"
MAN="$OUT/ubid-db-${STAMP}.manifest"
: > "$MAN"

TMPD="$(mktemp -d)"; trap "rm -rf $TMPD" EXIT

# seal <label> <destfile> -- reads plaintext on stdin, writes ciphertext to dest.
# The fifo + explicit wait make the ordering deterministic: gpg has exited and
# flushed before the ciphertext is hashed.
seal() {
  local label="$1" dest="$2" fifo="$TMPD/fifo" gpid
  rm -f "$fifo"; mkfifo "$fifo"
  gpg --batch --yes --trust-model always --compress-algo none \
      --recipient "$RECIPIENT" --encrypt --output "$dest" < "$fifo" &
  gpid=$!
  tee "$fifo" | sha256sum | cut -d" " -f1 > "$TMPD/plain.sha"
  wait "$gpid"
  printf "%s  plaintext-sha256   %s\n"  "$(cat "$TMPD/plain.sha")" "$label" >> "$MAN"
  printf "%s  ciphertext-sha256  %s\n"  "$(sha256sum "$dest" | cut -d" " -f1)" \
         "$(basename "$dest")" >> "$MAN"
}

echo "==> globals (roles, no passwords) -> encrypted"
if pg_dumpall --globals-only --no-role-passwords > "$TMPD/globals.sql" 2>"$TMPD/globals.err"; then
  seal "globals.sql" "$OUT/ubid-globals-${STAMP}.sql.gpg" < "$TMPD/globals.sql"
  shred -u "$TMPD/globals.sql" 2>/dev/null || rm -f "$TMPD/globals.sql"
else
  echo "!!  globals NOT dumped: $(head -1 "$TMPD/globals.err")" | tee -a "$MAN"
  echo "!!  the dump below is --no-owner --no-privileges, so it restores without them." >> "$MAN"
fi

echo "==> ${DB} -> encrypted custom-format dump"
pg_dump -d "$DB" -Fc --no-owner --no-privileges \
  | seal "${DB}.dump (pg_dump -Fc --no-owner --no-privileges)" \
         "$OUT/ubid-${DB}-${STAMP}.dump.gpg"

{
  echo "-- uBid database backup"
  echo "-- taken:    ${STAMP}"
  echo "-- host:     $(hostname) ($(hostname -I | awk "{print \$1}"))"
  echo "-- git head: $(git -C "$(dirname "${BASH_SOURCE[0]}")/../.." rev-parse HEAD)"
  echo "-- server:   $(psql -d "$DB" -tAc "select version()" | head -1)"
  echo "-- db size:  $(psql -d "$DB" -tAc "select pg_size_pretty(pg_database_size(current_database()))")"
  echo "-- tables:   $(psql -d "$DB" -tAc "select count(*) from information_schema.tables where table_schema='public'")"
  echo "-- enc key:  $(gpg --fingerprint --with-colons "$RECIPIENT" | awk -F: "/^fpr/{print \$10; exit}")"
} >> "$MAN"

sha256sum "$MAN" > "${MAN}.sha256"
echo; cat "$MAN"; echo
ls -la "$OUT"

if [ "${1:-}" != "" ]; then
  DEST="$1"
  echo "==> copying off-box to ${DEST}"
  ssh "$DEST" "mkdir -p ubid-preservation/db"
  scp "$OUT"/ubid-*-"${STAMP}".*.gpg "$MAN" "${MAN}.sha256" "${DEST}:ubid-preservation/db/"
  echo "==> re-hashing at the destination"
  ssh "$DEST" "cd ubid-preservation/db && sha256sum ubid-*-${STAMP}.*.gpg"
  echo "    (compare with the ciphertext hashes above; they must match)"
fi
