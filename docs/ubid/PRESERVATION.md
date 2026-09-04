# uBid preservation — what survives the loss of this machine

**Phase 0 of the [master roadmap](./UBID-MASTER-ROADMAP.md). Addresses F-22.**
**Status: MITIGATED, not closed.** The gap that remains is named at the end.

The uBid build lives on one server, `155.117.40.122`. Its only git remote is
upstream `github.com/mercurjs/mercur`, which is not ours and cannot receive our
work. Every "PROVEN / FROZEN" claim in this repository therefore rested on a
single disk. This document records what has been done about that, what it
actually proves, and what it does not cover.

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

**The lesson is in the tooling, not the incident.** A bundle is a snapshot, and a
snapshot silently rots. `ops/backup/ubid-backup.sh` exists so that refreshing it
is one command, and this file exists so the next person can tell a live backup
from a fossil.

## 2 · What is covered now

A bundle of **every ref and every object** at the current tip, held on a second
machine.

- **Artifact** `ubid-mercur-<tip>.bundle` (~198 MB)
- **On the server** `~/ubid-preservation/`
- **Off-box** `administrator@<workstation>:~/ubid-preservation/`
- **Refresh** `ops/backup/ubid-backup.sh [user@host]`

Covered: all 27 uBid commits, both branches, all 156 tags including the
annotated `storefront-v1` baseline, full upstream history, and — as of this
commit — the systemd units under `ops/systemd/` and the nginx vhost under
`ops/nginx/` (verified byte-identical to the live `/etc/nginx/sites-enabled/`
copy).

## 3 · How it was verified

Not by trusting the copy. In order:

1. `git bundle verify` on the source box — *"The bundle records a complete history."*
2. `sha256` on both sides — `f58c55f6ecb6373c…` identical, so the off-box copy is byte-identical.
3. `git bundle verify` again on the off-box copy, from inside a repository.
4. **Restore**: `git clone --bare` from the off-box bundle alone.
5. The restored copy holds **27/27** uBid commits and resolves `ubid/storefront-v1` to `09c10faa`.
6. All **18** frozen-baseline commits resolve to real commit objects in the restored copy.
7. All **10** `docs/ubid/` files present; `UBID-MASTER-ROADMAP.md` hashes to `03e0d0aaf84cc350…` in the restored copy and on the live server.

Identical commit sha implies an identical tree, so the restored source *is* the
certified source — that part is cryptographic, not a claim.

## 4 · What is NOT covered — read this before relying on any of it

**a. Secrets.** `apps/api/.env`, `apps/api/.env.production` and
`apps/storefront/.env` are untracked by design and are **not** in the bundle. Only
their key names and hashes are recorded here; the values were deliberately not
moved off-box. Losing the disk means re-deriving `DATABASE_URL`, `REDIS_URL`,
`JWT_SECRET`, `COOKIE_SECRET`, `UBID_SECRET_KEY`, and the Shopify OAuth pair.
JWT and cookie secrets can simply be regenerated (every session invalidates);
the Shopify credentials come from the Shopify partner account.

| file | bytes | sha256 (first 16) |
|---|---:|---|
| `apps/api/.env` | 1461 | `741e9cc35799015f` |
| `apps/api/.env.production` | 862 | `34d67143b8d4f85d` |
| `apps/storefront/.env` | 486 | `0b61a90c2e7eac0c` |

**b. The database.** Every seller, product, category link, order and price list
lives in Postgres on that one disk and is **not** backed up. The catalogue is
re-seedable from the importer, but the canonical department taxonomy, the seller
accounts and the 111 test orders are not. *This is now the largest single-disk
exposure remaining.*

**c. Uploaded media.** `file-local` backend — files sit on that disk.

**d. A compile from the restore.** The success metric in F-22 asks for a restore
*that compiles*. The restore is proven to reproduce the exact certified source;
it has **not** been built on a second machine, which needs the bun toolchain and
a dependency install. Until that is done, F-22 is mitigated, not closed.

## 5 · Open rulings

1. **Where uBid's own remote lives** — whether the repository may be pushed to a
   hosted remote at all, and if so, which account and private or public. Nothing
   has been pushed. The roadmap's own instruction stands: *do not push before the
   owner rules on hosting — but do not leave it single-disk either.* The bundle
   satisfies the second half without pre-empting the first.
2. **Whether database and secrets may go off-box**, and if so under what
   protection. Both carry credentials or personal data; neither was moved on my
   own authority.
