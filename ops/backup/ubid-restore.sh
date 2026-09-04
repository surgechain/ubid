#!/usr/bin/env bash
# Rebuild uBid from the off-box artifacts alone, on a machine that is not the
# uBid server. This is the F-22 proof, written down so it can be re-run.
#
#   ops/backup/ubid-restore.sh <workdir>
#
# It reads ONLY from $UBID_PRESERVATION (default ~/ubid-preservation):
#   ubid-mercur-<tip>.bundle          the source
#   db/ubid-mercur-<stamp>.dump.gpg   the database
#   media/ubid-media-<stamp>.tar.gz.gpg   the uploads
#
# It never contacts 155.117.40.122. That is the point: if it needs the server,
# it is not a disaster-recovery procedure.
#
# It never writes to an existing database. It builds its own PostgreSQL cluster
# under <workdir> so a restore cannot land on top of anything that matters --
# the surest way to not overwrite production is to not be able to reach it.
set -euo pipefail

WORK="${1:?usage: ubid-restore.sh <workdir>}"
SRC="${UBID_PRESERVATION:-$HOME/ubid-preservation}"
PGBIN="${PGBIN:-/usr/lib/postgresql/14/bin}"
PORT="${UBID_RESTORE_PORT:-5433}"
GNUPGHOME="${GNUPGHOME:-$HOME/.ubid-backup-gnupg}"; export GNUPGHOME

say() { printf '\n== %s\n' "$*"; }
newest() { ls -1t "$1" 2>/dev/null | head -1; }

BUNDLE="$SRC/$(cd "$SRC" && newest 'ubid-mercur-*.bundle')"
DUMP="$SRC/db/$(cd "$SRC/db" && newest 'ubid-mercur-*.dump.gpg')"
MEDIA="$SRC/media/$(cd "$SRC/media" && newest 'ubid-media-*.tar.gz.gpg')"
for f in "$BUNDLE" "$DUMP" "$MEDIA"; do
  [ -f "$f" ] || { echo "FATAL: missing artifact: $f" >&2; exit 1; }
done
gpg --list-secret-keys ubid-backup@surgechain.local >/dev/null 2>&1 || {
  echo "FATAL: the backup PRIVATE key is not in $GNUPGHOME -- the encrypted" >&2
  echo "       artifacts cannot be read here. Recovery stops until it is." >&2; exit 1; }

mkdir -p "$WORK"; cd "$WORK"

say "1/5 source, from the bundle only"
rm -rf mercur && git clone -q "$BUNDLE" mercur
git -C mercur checkout -q ubid/storefront-v1
echo "    HEAD $(git -C mercur rev-parse HEAD)"
echo "    $(git -C mercur log --oneline origin/main..ubid/storefront-v1 | wc -l) uBid commits"
git -C mercur fsck --no-progress --no-dangling 2>&1 | head -3

say "2/5 media, from the encrypted backup only"
rm -rf mercur/static
gpg --batch --quiet --decrypt "$MEDIA" | tar -xzf - -C mercur
echo "    $(find mercur/static -type f | wc -l) files restored"
MAN="${MEDIA%.tar.gz.gpg}.manifest"
if [ -f "$MAN" ]; then
  awk '/^-- per-file inventory follows/{f=1;next} f' "$MAN" > "$WORK/.media.sha"
  ( cd mercur && sha256sum -c "$WORK/.media.sha" >/dev/null ) \
    && echo "    per-file inventory: all files match" \
    || { echo "FATAL: media does not match its manifest." >&2; exit 1; }
fi

say "3/5 an isolated PostgreSQL cluster (never the live one)"
rm -rf pgdata && "$PGBIN/initdb" -D pgdata -U ubidrestore --auth=trust -E UTF8 \
  --locale=en_US.UTF-8 > initdb.log 2>&1
"$PGBIN/pg_ctl" -D pgdata -l pg.log -o "-p $PORT -k $WORK -c listen_addresses=''" start >/dev/null
trap '"$PGBIN/pg_ctl" -D "$WORK/pgdata" stop -m fast >/dev/null 2>&1 || true' EXIT
"$PGBIN/createdb" -h "$WORK" -p "$PORT" -U ubidrestore ubid_restore
echo "    cluster up on $WORK:$PORT, database ubid_restore created empty"

say "4/5 database, from the encrypted dump only"
gpg --batch --quiet --decrypt "$DUMP" > restore.dump
"$PGBIN/pg_restore" -h "$WORK" -p "$PORT" -U ubidrestore -d ubid_restore \
  --no-owner --no-privileges restore.dump 2> restore.log
echo "    pg_restore exit 0, $(grep -ci error restore.log || true) errors"
"$PGBIN/psql" -h "$WORK" -p "$PORT" -U ubidrestore -d ubid_restore -tAF'|' \
  -f mercur/ops/backup/ubid-db-verify.sql > state.txt
echo "    state fingerprint written to $WORK/state.txt -- diff it against the live one"
head -2 state.txt | sed 's/^/    /'

say "5/5 build"
export PATH="$HOME/.bun/bin:$PATH"
cd mercur
bun install > "$WORK/bun-install.log" 2>&1
NODE_OPTIONS=--max-old-space-size=3072 bun run build --concurrency=1 > "$WORK/build.log" 2>&1 \
  && echo "    build OK" || { echo "    BUILD FAILED -- see $WORK/build.log"; exit 1; }

# The two traps that have bitten this build before. Source compiling is not the
# same as the shipped artifact existing.
[ -d packages/core/.medusa/server ] \
  && echo "    packages/core/.medusa/server present ($(find packages/core/.medusa/server -type f | wc -l) files)" \
  || { echo "    FAIL: packages/core has no .medusa/server -- production runs from there, not src." >&2; exit 1; }
[ -f packages/vendor/dist/extension-targets.js ] \
  && echo "    packages/vendor/dist/extension-targets.js present (Seller Center can build)" \
  || { echo "    FAIL: packages/vendor was not built -- apps/vendor will fail on it." >&2; exit 1; }

cat <<TXT

Recovered into $WORK. What is NOT here, and must come from elsewhere:

  apps/api/.env, apps/api/.env.production, apps/storefront/.env
      Untracked by design; the backup carries their key names, not their values.
      DATABASE_URL and REDIS_URL are re-pointed at the new host; JWT_SECRET and
      COOKIE_SECRET can be regenerated (it only invalidates live sessions); the
      Shopify pair comes from the Shopify partner account.

  A Redis instance, and a DNS/TLS front for the new host.

TXT
