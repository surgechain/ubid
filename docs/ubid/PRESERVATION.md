# uBid preservation — what survives the loss of this machine

**Phase 0 of the [master roadmap](./UBID-MASTER-ROADMAP.md). Addresses F-22.**
**Status: CLOSED — see §8.** What is covered, what it proves, and what it does not.

The uBid build lives on one server, `155.117.40.122`. Its only git remote is
upstream `github.com/mercurjs/mercur`, which is not ours and cannot receive our
work. Every "PROVEN / FROZEN" claim in this repository therefore rested on a
single disk. Three things had to leave that disk: the **source**, the
**database**, and the **uploaded media**. All three now have.

---

## 1 · What was found

An off-box bundle already existed from **2 September** — and it was worse than
having none, because it looked like a backup:

| | commits |
|---|---|
| uBid commits on `ubid/storefront-v1` | **27** |
| held by the 2 September bundle | **7** |
| **missing from it** | **20** |

Everything of consequence was in the missing 20: the canonical taxonomy
(`0266c8bf`), the merchandise-first homepage (`7d1b1e41`), the entire Phase 2A
Shopify connector (`d6c83b30`, `085caaa3`, `31a954dc`), PriceProposal
(`75115ee8`), Deal Check and the Seller Center (`b4c9af63`, `9b58817c`,
`2d8bc003`), and the roadmap itself (`09c10faa`).

**The lesson is in the tooling, not the incident.** A snapshot silently rots, so
every backup here is a one-command refresh, and each one records the hashes that
let the next person tell a live backup from a fossil.

## 2 · The four scripts

All four live in `ops/backup/` and take an optional `user@host` to copy off-box
and re-hash at the destination.

| script | covers |
|---|---|
| `ubid-backup.sh` | source — a git bundle of every ref and object |
| `ubid-db-backup.sh` | the PostgreSQL database, **encrypted** |
| `ubid-media-backup.sh` | uploaded media under `static/`, **encrypted** |
| `ubid-restore.sh` | rebuilds all three on a machine that is not this one |

**Encryption.** `ubid-db-backup.sh` and `ubid-media-backup.sh` pipe their output
straight into `gpg` through a fifo, so the plaintext never touches the server's
disk. They encrypt to `uBid Preservation Backup <ubid-backup@surgechain.local>`,
fingerprint `C844 C266 B02F 1D52 BC50 2FE8 728C 5847 7FEE 8193`. **Only the
public half is on the server.** The server can therefore make a backup it cannot
itself read — verified: `gpg --decrypt` on `155.117.40.122` fails with
*"decryption failed: No secret key"*. Both scripts refuse to run at all if the
public key is missing, rather than quietly writing plaintext.

Each backup records **two** hashes: the sha256 of the plaintext *before*
encryption and of the ciphertext. Matching ciphertext proves the copy arrived
intact; matching plaintext after decryption at the far end proves the encryption
round-trip itself, which a ciphertext hash alone does not.

## 3 · Artifacts — 4 September 2026

Held in `~/ubid-preservation/` on **both** `155.117.40.122` and the off-box
workstation. Every hash below was computed independently on both machines.

| artifact | bytes | sha256 |
|---|---:|---|
| `ubid-mercur-bab42dbd.bundle` | 207 846 831 | `19a9b77fad357e61e9a7b928f001b3a9739d2db7f0e74c60f5985771f4eaf27a` |
| `db/ubid-mercur-20260904T032304Z.dump.gpg` | 2 190 136 | `24b0d0928508c2a001ecd7db0f1fd31866f995efbb043c440cb7b0a44d9c422f` |
| `db/ubid-globals-20260904T032304Z.sql.gpg` | 1 192 | `707e007b2189fcd7a5cab6acdb787e3722d85792082f6fac707876c58ad65154` |
| `media/ubid-media-20260904T032640Z.tar.gz.gpg` | 81 806 201 | `1971b72d533f23f901521eab001d08eedc2b298e3ec480aab7087b8b16d5b571` |

Plaintext hashes, recorded before encryption and reproduced after decryption
off-box:

| plaintext | sha256 |
|---|---|
| `mercur.dump` | `13a120d96eb538a578971ca858d3d6b05bca261fad33c47d8ff6ab47d283243d` |
| `globals.sql` | `cdf11cd55fb79ae82d20afb32b0e8aba64a7cff3b9c63892d6fc15bf4f263fe5` |
| `static.tar.gz` | `0952003d59f2fccda8f61b769e01b1ebd51a9a12a91d721ea09227303e75d51e` |

## 4 · How it was verified — by restoring, not by trusting

### Source
`git clone` from the off-box bundle **alone** yields `bab42dbd`, **28/28** uBid
commits, and every frozen baseline: `aea77356` `afae9c50` `c38dc6b6` `e7ec45b5`
`afc65779` `7a945a0e` `f55e3b6c` `7d1b1e41` `0266c8bf` `6bb2ce95` `6d6167ca`
`6f853d0c` `c1376839` `d6c83b30` `667f8b32` `085caaa3` `31a954dc` `69397e1a`
`01305596` `2e6adfa6` `75115ee8` `0a08c5ef` `076b8ead` `b4c9af63` `9b58817c`
`2d8bc003` `09c10faa` `bab42dbd`. `git fsck` on the restored repository is
clean. An identical commit sha implies an identical tree, so the restored source
*is* the certified source — that part is cryptographic, not a claim.

### Database
Restored on the **off-box workstation**, never over the live database, into a
PostgreSQL cluster built from scratch by `initdb` under the work directory. A
restore that cannot reach production cannot damage it.

`pg_restore` exited 0 with **0 errors**. `ops/backup/ubid-db-verify.sql` was then
run against the live database and the restored one; the two outputs are
**identical, 0 differences** — 215 tables, 45 sellers, 107 products, 307
variants, 39 categories, the **13 canonical departments**, 3 460 prices across
`eur,php,usd`, 8 price lists, 3 440 price rules, 214 customers, 111 orders, and
md5 content checksums over every price, product, seller, category and order row.
Schema shape matches too: 885 indexes, 386 constraints, 116 foreign keys, **0
NOT VALID** constraints, identical index-name and column-shape digests.

**The comparison was controlled.** A check that cannot fail proves nothing, so
one price amount was changed by 1 in the restored copy and the fingerprint was
re-run: it went red on `price_checksum` alone. The copy was then dropped,
restored again from the encrypted artifact, and matched live once more.

### Media
`static/` — 66 files, 81 901 537 bytes — is where `@medusajs/medusa/file-local`
puts every upload. Decrypted and unpacked off-box, then checked file by file
against the per-file inventory in the manifest: **66/66 match, 0 mismatches.**

## 5 · What is NOT covered — read this before relying on any of it

**a. Secrets.** `apps/api/.env`, `apps/api/.env.production` and
`apps/storefront/.env` are untracked by design and are **not** in any backup.
Only their key names and hashes are recorded here; the values were deliberately
not moved off-box. A recovery must supply `DATABASE_URL`, `REDIS_URL`,
`JWT_SECRET`, `COOKIE_SECRET`, `UBID_SECRET_KEY` and the Shopify OAuth pair.
The first two are re-pointed at the new host; JWT and cookie secrets can simply
be regenerated (it only invalidates live sessions); the Shopify credentials come
from the Shopify partner account.

| file | bytes | sha256 (first 16) |
|---|---:|---|
| `apps/api/.env` | 1461 | `741e9cc35799015f` |
| `apps/api/.env.production` | 862 | `34d67143b8d4f85d` |
| `apps/storefront/.env` | 486 | `0b61a90c2e7eac0c` |

**b. Nothing else.** The remote is no longer on this list — see §6.

**c. Backup key custody.** The private half of the preservation key exists in
exactly one place, the off-box workstation's `~/.ubid-backup-gnupg`. **Lose it
and the encrypted database and media are unrecoverable** — the encryption that
makes it safe to move them off-box is also a way to lose them. That key needs a
second custody location before this is genuinely durable.

**d. Both copies are online machines.** "Off-box" here means a second host, not
offline or immutable storage. It survives losing a disk; it does not survive
credential compromise across both.

## 6 · The remote — CLOSED

**`https://github.com/surgechain/ubid` (private).** The repository now holds the
complete history: **2 branches, 156 tags, 166 refs**, tip `bab42dbd`.

Verified by cloning back **from GitHub**, not by trusting the push report:

- HEAD resolves to `bab42dbda3d368df31e401ea231600b1a0cc1e5c`;
- **28/28** uBid commits, and all **28** frozen baselines resolve to real commits;
- the cloned tree is `1b051b7954cbbd33ebd4170d1e644c7e5a70d8f0` — **byte-identical
  to the working tree on `155.117.40.122`**;
- `git fsck` clean; all 66 `static/` media files present.

Nothing was rewritten. Every frozen SHA is the SHA it always was.

### The trap that cost the first three attempts

A Personal Access Token **cannot push this repository at all**, no matter how
many times it is retried:

    ! [remote rejected] (refusing to allow a Personal Access Token to create or
      update workflow `.github/workflows/integration-tests.yml` without `workflow` scope)

Upstream Mercur ships six files under `.github/workflows/`, and **25 commits in
the history touch them — 0 of our 28 do**. So the block is inherited, not ours,
and the only ways past it are a token carrying `workflow` permission or a
rewrite that would have changed every frozen SHA. The rewrite was not an option.

**An SSH deploy key is not subject to that rule.** A write-enabled deploy key
(`SHA256:EfV0foknhTqnoUQVMk2Z2SMhaTzaX/Wh2KbqOAHdVy8`, private half in
`~/.ssh/id_ed25519_ubid_github` on the workstation and nowhere else) was
registered on the repository, and the push went through unchanged. Anyone
hitting this again should reach for the key, not for a bigger token.

**Credential hygiene.** The PAT was used only through a `/dev/shm` `GIT_ASKPASS`
shim and deleted immediately; **0 occurrences** in `~/.git-credentials`,
`~/.gitconfig` or any `.git/config`. It was pasted into a chat transcript, so it
must be treated as exposed and **rotated**. A deploy key is the better long-term
answer precisely because it never has to be pasted anywhere.

**Secret scan before the push.** The tree and all 28 uBid commits were scanned
for credential-shaped files and for `github_pat_`/`ghp_`/`AKIA`/`sk_live_`/
`BEGIN PRIVATE KEY`/`xoxb-`. The only hits are upstream Mercur's own public demo
defaults — `supersecret` in `medusa-config.ts` and the CI workflow, the
`seller@mercur.dev` demo login in the README, and `.env.test` fixtures — all
already public in `mercurjs/mercur`. **No uBid credential was pushed.** The live
`.env` files remain untracked and are in no backup.

## 7 · F-22 — the build from the restore

F-22 asks for a restore *that compiles*. It was performed on the off-box
workstation, reading **only** `~/ubid-preservation/` — the bundle, the encrypted
dump, the encrypted media — and never contacting `155.117.40.122`.

`bun install` resolved 2 061 packages, and **all 12 workspace packages build**,
including the two artifacts that production actually runs on:

| trap | why it matters | result |
|---|---|---|
| `packages/core/.medusa/server` | production executes from **`.medusa/server`**, not `src` — a source tree that merely compiles is not enough | **1 945 files**, patches copied |
| `packages/vendor/dist/extension-targets.js` | the Seller Center at `/seller` builds from `packages/vendor`'s **dist**; without this file the app build fails | **built**, 122 widget zones |
| `packages/admin/dist/extension-targets.js` | same for the admin dashboard | **built**, 146 widget zones |

### 🚨 The heap trap, and why a first pass goes red
Both panel packages die in the **type-declaration** step, not the bundle step:

    Error [ERR_WORKER_OUT_OF_MEMORY]: Worker terminated due to reaching memory
    limit: JS heap out of memory

The ESM bundle reports **success** immediately before it, so the log looks like
a passing build right up to the failure — and because `generate:targets` runs
*after* `tsup`, `extension-targets.js` is silently never written. The fix is
`NODE_OPTIONS=--max-old-space-size=6144`; with it, `packages/vendor` takes ~4
minutes in dts and `packages/admin` **393 seconds**. Budget for it: a build that
looks hung in dts is usually working.

`ops/backup/ubid-restore.sh` asserts both artifacts exist after the build and
fails loudly if either is missing, so this cannot be mistaken for success again.

## 8 · Status

| Phase 0 element | state |
|---|---|
| Source off-box (bundle) | **closed** — restore-verified, 28/28 |
| Source on a remote we control | **closed** — `surgechain/ubid`, clone-back verified |
| Database off-box, encrypted | **closed** — round-trip hashes match |
| Database restore proven | **closed** — identical to live, 0 diffs, controlled |
| Persistent media | **closed** — 66/66 verified |
| Build from the restore (F-22) | **closed** — 12/12 packages, both traps asserted |
| Backup-key custody | **OPEN** — one copy only, §5c |
| Secrets off-box | **OPEN by ruling** — key names and hashes only, §5a |

**F-22 is closed. Phase 0 is closed with two named limitations**, neither of
which is a source-durability gap: the private key custody in §5c, and the
deliberate exclusion of secrets in §5a.

**Not run:** the mutating acceptance gates (`ops/acceptance/regression.py` and
its siblings) register customers, complete real checkouts, and create sellers
and promotions. Running them during a preservation pass would have written new
marketplace state as a side effect of taking a backup, so live was verified
read-only instead — all services active, `/`, `/dashboard`, `/seller` and
`/health` all 200 through Cloudflare, the tracked `ops/nginx/` and
`ops/systemd/` files still byte-identical to `/etc`, and the database
fingerprint unchanged from the one the backup captured. The gates remain
available and should be run under their own change window, not this one.
