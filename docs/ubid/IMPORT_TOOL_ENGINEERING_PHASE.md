# uBid Import Tool — engineering phase

**Status:** DESIGN ONLY, 2026-12-25. No code, schema, service or deployment was
created, modified or run to produce it. Owner scope: sellers already trading on
**Lazada, Shopee, eBay and Amazon** import their listings into uBid.

**Two rules that shape everything below.**

1. **Official seller APIs with the seller's own OAuth grant, read-only. Never
   scraping.** Scraping these marketplaces breaches their terms, gets the
   seller's own account banned rather than ours, and produces data we cannot
   stand behind. It is out of scope in every phase.
2. **CSV/Excel first.** It needs no partner approval, no OAuth app review and no
   legal sign-off, so it is the only path that can ship while every API
   question below is still open.

⚖️ **Every marketplace's API terms are UNKNOWN and flagged for legal review.**
Developer-programme terms govern what may be stored, for how long, whether data
may be shown to a third party (uBid's buyers), and whether a competing
marketplace is an allowed use at all. **That last question is existential for
this feature and nobody has answered it.** No phase past I1 should start before
legal has read the four developer agreements.

---

## 1. What exists today — verified, not assumed

| Thing | State on 2026-12-25 |
|---|---|
| `packages/registry/src/product-import-export/` | **Exists** — 22 files: `POST /vendor/products/import`, `GET /vendor/products/export`, vendor import/export pages, upload drawer, import summary, import template, and two workflows. All 15 paths declared in `registry.json` exist on disk. |
| …is it **installed**? | **No.** `@mercurjs/registry` is `private: true` and unpublished; `apps/api/package.json` does not depend on it; `medusa-config.ts` does not load it. It is a **scaffold source** to copy in, shadcn-style — not a running feature. |
| Upstream core-flows | `import-products`, `import-products-as-chunks`, `export-products` workflows are present in `@medusajs/core-flows` 2.18.0. |
| `apps/api/src/lib/ubid-import/` | **Exists** — `csv.ts` (`parseCsv`, `isValidGtin`, `normalise`, `contentHash`), `matcher.ts`, `category.ts` (`resolveCategory`, thresholds 0.9 auto / 0.45 propose), `commit.ts`, `repo.ts`, `seller.ts`. |
| `ubid_import_job` / `_item` / `_event` / `_source` | **Exist, and are empty — 0 rows each. The pipeline has never run.** |
| GTIN coverage | **0 of 250 live variants** carry `ean`, `upc` or `barcode`, so the matcher's decisive GTIN tier matches nothing. |
| `apps/api/src/lib/ubid-shopify/` | **Exists and is the precedent to copy**: `oauth.ts`, `secrets.ts` (AES-256-GCM, fails closed), `signing.ts`, `webhooks.ts`, `ingest.ts`, `normalise.ts`, `reconcile.ts`, `sync.ts`. |

🔑 **Two of these rows are warnings, not assets.** A pipeline that has never run
is untested in the only way that counts, and a matcher whose strongest signal is
absent from the entire catalogue will fall through to its weak tiers on every
row. Both were recorded on the board before this document and neither is fixed
by adding four more sources.

### 1.1 Verifying the HTTP claim honestly

`POST /vendor/products/import` returns **401** on the running API — but so does
`GET /vendor/zzz-nonsense`. The `/vendor/*` auth middleware runs before routing,
so **401 proves nothing about whether a route exists.** The claim that the block
is not installed rests on the filesystem and the dependency graph, which are
unambiguous, not on that response.

---

## 2. The channels, and what is actually available

Researched 2026-12-25. **Package maintenance status was not individually
verified and must be re-checked before adoption** — several results were visibly
stale.

| Channel | Official Node SDK? | Auth shape |
|---|---|---|
| **Amazon** | **Yes** — Amazon publishes a JavaScript SDK for Node.js for SP-API (`@amazon-sp-api-release/amazon-sp-api-sdk-js`), Swagger-generated, Node 18+, with Login with Amazon token exchange. | LWA OAuth |
| **eBay** | **Partly** — eBay ships an official **OAuth client library** for Node, but the listed official Node SDKs cover OAuth, digital signatures and event notifications, **not** Sell Inventory. Community TypeScript clients cover Inventory. | OAuth 2.0, scope `sell.inventory` |
| **Lazada** | **No official Node SDK found.** Every Node package located is community-maintained and several are lapsed. | OAuth via `auth.lazada.com`, code exchanged at `/auth/token/create` |
| **Shopee** | **No official Node SDK found.** | Per-shop OAuth; HMAC-SHA256 signature on every v2 call; refresh at `POST /api/v2/auth/access_token/get` |

**Access is gated, not just technical.** Shopee's programme reportedly restricts
access by region and seller tier, and app credentials are issued per app in the
Partner Center. **Whether uBid qualifies at all is UNKNOWN** and is a
prerequisite question, not an implementation detail.

🔑 **Three of four channels would mean maintaining our own client.** That is the
real cost of this feature, and it is recurring — these APIs version and deprecate
on their own schedule. It is the strongest argument for the buy option in §3.

---

## 3. Buy option — a unified connector API (API2Cart)

| Question | Answer |
|---|---|
| Coverage | Marketed as supporting Amazon SP-API, eBay, Lazada, Shopee among many others. |
| **Price** | **UNKNOWN.** The vendor publishes **no prices** — its pricing page is a feature table with "Request a price". Third-party aggregators disagree with each other: one lists $300/$500/$700 per month tiers, another a $500 start, another a $300–$1,000 range, and G2 records no pricing at all. Plan limits appear as 20,000 requests / 10 stores at entry and 200,000 / 50 at the next tier. **These are secondhand and must be quoted directly.** |
| **Data terms** | **UNKNOWN.** Whether a reseller's terms permit uBid to ingest a seller's listings from a competing marketplace is exactly the legal question in the banner — and buying a connector does not answer it, it only moves who asks. |
| **Privacy** | Privacy policy has a *Retention of Personal Data* section and claims GDPR measures with 72-hour breach reporting; **the retention periods themselves were not readable** from search and must be read from the policy. PH seller data flowing through a third party is a question for legal, not engineering. |

**Recommendation.** Treat it as a genuine option for I3, priced by a direct
quote, and **not** as a way to skip the legal review. It removes four clients'
maintenance; it adds a processor in the middle of seller data. The decision is
the owner's and needs the quote and the terms side by side.

---

## 4. The invariants an import must not break

These are not new rules. They are the existing ones, restated because an
importer is the most likely thing to violate them at scale.

- **Everything lands as `DRAFT`, pending seller review.** No import publishes.
- **F-30 — weights and dimensions are never invented or defaulted.** If a source
  supplies grams but no dimensions, the honest result is a recorded weight and
  `shippable_state = INCOMPLETE`: visible work, not a silent gap. `ubid-intake`
  already refuses `0` with its own message, separate from "not a number", and an
  API import gets the same refusal. **A parcel that weighs nothing is a missing
  measurement, not a light one.**
- **F-38 — a peso price must carry provenance.** A foreign-currency listing
  price is **not** a PHP price. It may be stored as the source's own amount and
  currency, and it may be *shown to the seller as a reference*, but it may not
  become a uBid peso price without passing the FX gate: a recorded rate with a
  source and an observed date, or seller re-entry. **A hardcoded multiplier is
  refused by construction** — that is what produced the 1,112 fabricated prices
  F-38 exists to stop.
- **No imported price may become a "was".** C-12 refuses a `BASELINE` as a
  discount reference; an import writes baselines, so an imported price can never
  substantiate a strikethrough.
- **Tokens are encrypted and referenced, never stored in the clear**, following
  `ubid-shopify/secrets.ts`: AES-256-GCM under a key outside the database, and
  an unset or malformed key is an error at read or write, not a silent fallback.
  **Tokens never appear in chat, in the repository, in a log line, or in an API
  response.**
- **Seller isolation.** An import writes only to the authenticated seller's own
  offers. F-39 closed fifteen cross-seller write holes; an importer is a bulk
  write path and gets the same ownership check, enforced in SQL.

---

## 5. Phases

### I0 · Make the existing pipeline real
- **Reuse** `ubid_import_job/_item/_event/_source`; `ubid-import/csv.ts`;
  `ubid-intake`'s refusal vocabulary and all-or-nothing discipline.
- **Adapt** `matcher.ts` for a catalogue with **no GTINs** — its decisive tier
  is dead here, so the weaker tiers' thresholds must be re-justified against
  real data rather than inherited.
- **Build** nothing new. **Run the pipeline for the first time** and record what
  it actually does on real rows.
- **Done when** `ubid_import_job` has a non-zero row count and a seller has
  reviewed a draft produced by it.

### I1 · CSV / Excel import, seller-facing
- **Reuse** the registry block's import template, upload drawer and summary
  screens — **install the block** rather than rewriting it.
- **Adapt** the upstream `import-products` workflow to write offers scoped to
  one seller and to land everything as `DRAFT`.
- **Build** the review screen: per-row accept/reject, a visible
  **missing-measurement** count, and a **price-provenance** prompt that refuses
  to proceed on a foreign amount.
- **Done when** a seller imports a spreadsheet, reviews it, and publishes — with
  every unmeasured row still refusing to be shippable.

### I2 · One real channel, read-only OAuth
- **Reuse** `ubid-shopify`'s whole shape: `oauth.ts`, `secrets.ts`, `signing.ts`,
  `sources.ts`, `reconcile.ts`.
- **Adapt** it into a `ChannelConnector` interface so channels two through four
  are configuration rather than new subsystems.
- **Build** the first connector. **Amazon first**, because it is the only channel
  with a genuine official Node SDK — the least client code we have to own.
- **Done when** a seller grants read-only access, their listings arrive as
  drafts, and revoking the grant stops the sync.
- ⚖️ **Blocked until legal clears the developer agreement.**

### I3 · The remaining channels, or the buy decision
- **Reuse** the `ChannelConnector` interface from I2.
- **Build** eBay (official OAuth library + a client for Inventory), then Lazada
  and Shopee — **or** adopt a unified connector after a direct quote and a terms
  review.
- **Done when** three channels work, or the buy decision is recorded with the
  quote and the terms attached.

### I4 · Keeping it true
- **Reuse** `reconcile.ts`'s drift detection; `ubid-alerts`' dispatch.
- **Build** scheduled re-sync, stock and price drift reporting, conflict rules
  when both sides change, and a clean disconnect that **leaves uBid listings
  intact** rather than deleting a seller's catalogue.
- 🔑 **Deletion is never mirrored automatically.** A listing removed on Lazada
  must not silently remove the uBid offer — that is an irreversible action
  triggered by a system we do not control.

---

## 6. Owner decisions

1. **Legal review of four developer agreements** — may uBid, a competing
   marketplace, ingest and display these listings? Blocks I2 onward.
2. **Buy or build** the connector layer, once a direct quote exists.
3. **Which channel first.** Amazon is the engineering answer; the commercial
   answer may be Shopee or Lazada, since that is where PH sellers are.
4. **Re-sync cadence** and what happens on conflict.
5. **Whether to install the registry block** or fork it — installing copies the
   code into our tree and we own it from then on.
