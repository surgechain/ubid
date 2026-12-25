# uBid Live Commerce — engineering phase

**Status:** DESIGN ONLY, 2026-12-25. No code, schema, service or deployment was
created, modified or run to produce this document. Owner scope: *"LIVE SELLING
like Shopee Live"*.

**The governing constraint, stated once.** We code the commerce and the realtime
layer now and buy the video later. Every phase below is therefore written so
that it can be built, tested and demonstrated **before any provider contract
exists**, against a fake provider that loops a local test file. The real-provider
spike is the last phase, not the first, and nothing earlier may depend on it.

**Video never runs on `tradingvalidator2`.** No RTMP ingest, no transcode, no
packaging, no origin. This host runs `mercur-api` and `mercur-storefront` and
shares CPU with another team. Media is a managed service, bought.

---

## 1. What exists today — the honest baseline

Verified against the repository and the live host on 2026-12-25, not assumed.

| Thing | State |
|---|---|
| `/ph/live` | **Exists** — an honest `ComingSoon` that already states the intent: *"sellers will be able to show and sell stock in real time, and you will be able to buy from the stream."* |
| `/ph/videos` | **Exists, but plays nothing.** `VideoRail` (92 lines) renders product **images**. There is no `<video>` element. |
| Any video library | **None.** No `hls.js`, no player, no media dependency anywhere in `apps/storefront` or `apps/api`. |
| Realtime | **SSE exists** — `packages/registry/src/messaging/api/{admin,store,vendor}/messages/events/route.ts` serve `text/event-stream`. One-way, per-user messaging. No WebSocket anywhere. |
| Auction / bidding | **None.** The closest is `ubid-bargain` (private 1:1 negotiation with a seller mandate) and `ubid-proposals`. Neither is an auction. |
| Money | `ubid-ledger` is **frozen** at `f83e9e7d` ([`ADR-009`](./ADR-009-payment-provider-and-ledger-trigger.md): *"the financial core is frozen … this ADR does not reopen it"*). Integer centavos end to end. |
| Payments | **PARKED.** No Xendit credentials. Nothing in this build can capture a peso. |

🔑 **The last row is the most important line in this document.** A live auction
that takes money is blocked by exactly the same wall as everything else — and
the honest consequence is designed for in L4, not discovered there.

---

## 2. Bought, never built

RTMP ingest → transcode → low-latency HLS is a managed service. We do not build
ingest, we do not run transcode, we do not operate an origin or a CDN.

### 2.1 Candidates, and what is genuinely unknown

| Provider | Model |
|---|---|
| **Mux** | Video API; live streaming with low-latency HLS |
| **Cloudflare Stream** | Live + recording, Cloudflare edge |
| **Amazon IVS** | Managed low-latency live, AWS-native |
| **LiveKit** | WebRTC-first; self-host or cloud |

**Price and Manila latency are UNKNOWN and are deliberately left blank here.**
They are not filled in from memory. A stale price or a guessed latency in a
control document is precisely the drift this project has been correcting all
day — and glass-to-glass latency to Philippine viewers cannot be learned from a
pricing page at all.

### 2.2 How to make them known — the L5 spike protocol

Each candidate is measured the same way, and the result is recorded with the
date it was taken:

1. **Glass-to-glass latency**, Manila ingest → Manila playback. A visible
   running clock is filmed by the encoder; a viewer screenshot is differenced
   against it. Measure at p50 and p95, on both fixed line and mobile data —
   Philippine viewing is mobile-first and the p95 is what breaks an auction.
2. **Rebuffer ratio** over a 30-minute stream at 720p and 1080p.
3. **Time-to-first-frame** from a cold viewer.
4. **Cost of one realistic stream**: 90 minutes, 1080p, N concurrent viewers,
   including recording and storage for the retention period L3 settles on.
   Price the *recording and egress*, not just the stream minute.
5. **What happens on ingest loss** — does the provider hold the slot, and for
   how long?
6. **Region** — is there a Singapore or Hong Kong edge, and does the contract
   permit PH data to sit there?

Until all six are recorded for a candidate, that candidate's row stays blank.
**A blank is a true statement; a plausible number is not.**

---

## 3. Where each part lives

| Part | Home | Why there |
|---|---|---|
| Live session model, auction engine, settlement | **`mercur-api`** | Money and state must sit with the frozen ledger and the existing modules. |
| Chat + event fan-out | **A separate WebSocket service** | See §4. |
| Buyer viewing, chat, bidding | **Storefront `/ph/live`** | The route already exists as a stub. |
| Seller go-live, stock, moderation | **Vendor dashboard** (`packages/vendor`) | Sellers already manage offers there. |
| Seller gating, takedown, recordings | **Admin panel** (`packages/admin`) | Approval is a uBid decision, not a seller one. |
| Video ingest, transcode, delivery, recording | **Provider** | Never ours, never this host. |

---

## 4. Realtime — a separate WebSocket service

**Why separate, not in `mercur-api`.** A live room holds thousands of idle
sockets for an hour. Medusa's request-scoped container is built for short
request/response work, and pinning a long-lived connection to it starves the
pool that checkout needs. A collapse of chat must never be able to take down
ordering. Separate process, separate scaling, separate failure domain.

**Why not SSE, given SSE already exists here.** SSE is one-way. Chat and bidding
are bidirectional, and an auction needs an acknowledged, ordered channel the
client can write to. The existing SSE routes stay exactly as they are for
messaging; this is a different problem.

🔑 **The socket carries no authority.** It is a transport for *notifications of
decisions already made* by `mercur-api`. A bid is an HTTP POST to the API; the
socket only tells the room what the API decided. A socket that could accept a
bid directly would be a second, unaudited write path into money — the defect
class F-39 spent a day closing.

**Also required:** per-connection rate limits, a room cap, backpressure that
drops chat before it drops auction events, and a replay-on-reconnect window so
a viewer who drops for 10 seconds does not miss the close.

---

## 5. The `LiveProvider` adapter, and the fake that comes first

One narrow interface, two implementations. The fake is written **first** and
stays forever — it is how the auction suite runs in CI without a contract.

```
interface LiveProvider {
  createStream(sessionId)   -> { ingestUrl, streamKeyRef, playbackId }
  endStream(sessionId)      -> void
  playbackUrl(playbackId)   -> url
  recordingFor(sessionId)   -> { url, durationMs } | null
  health(sessionId)         -> { state, ingestConnected, viewerCount | null }
}
```

- **`FakeLiveProvider`** serves a looping local test file and a synthetic clock
  overlay, reports a configurable fake latency, and can be told to drop ingest
  on command. Every auction and moderation test runs against it.
- **`viewerCount` may return `null`, and the UI must render nothing when it
  does.** Carried over from the engagement work: an unreadable count is `null`,
  never `0`, and never a floor. A live viewer count is the single most tempting
  number on the page to inflate, and the honesty gate (`ops/honesty/check.ts`)
  already fails any buyer-visible number that cannot be traced to a real source.
- **`streamKeyRef` is a reference, never a key.** See §9.

🔑 **The adapter is judged by one test: can the whole of L1–L4 be demonstrated
to the owner with no provider account in existence?** If any phase cannot, the
abstraction is in the wrong place.

---

## 6. Server-authoritative auctions, and the stream-delay cushion

**The problem.** A viewer sees the stream 2–8 seconds after it happened, and
*different viewers see it at different delays*. A naive auction closing "when
the seller says stop" systematically robs whoever has the worst connection —
which in Manila correlates with being on mobile data.

**The rules, all server-side:**

1. **Server time decides everything.** A bid's time is when `mercur-api`
   received it. Client timestamps are ignored, not trusted-but-verified.
2. **The close is announced before it happens.** A lot closes at an absolute
   server time published to every client when the lot opens, so every viewer
   counts down to the same instant regardless of their delay.
3. **A soft close / anti-sniping extension.** Any accepted bid inside the final
   `T_extend` seconds pushes the close out by `T_extend`. This is the standard
   remedy and it also absorbs delay jitter.
4. **The cushion.** `T_extend` must exceed the **p95** glass-to-glass latency
   measured in L5 — not the p50. Until L5 produces that number, the cushion is a
   **configured value with no default**, and the auction refuses to open a lot
   if it is unset. The system must not invent a cushion any more than it invents
   a weight.
5. **Bids are idempotent** on a client-supplied key, so a retry over a flaky
   mobile connection cannot double-bid.
6. **Ordering is the database's**, not the socket's, under a per-lot lock — the
   same `pg_advisory_xact_lock` pattern the rewards ledger uses, which was
   proven against a real race with a naive control that over-grants.

---

## 7. Auction trust

- **Pre-qualified bidders.** A buyer is admitted to bid *before* the lot opens:
  verified account, a payment instrument on file, and no open unpaid win. The
  qualification is recorded with its reason, so a refusal can be explained.
- **Proxy bidding.** The buyer submits a maximum; the server bids the minimum
  increment needed on their behalf. **The maximum is never sent to the client,
  never broadcast, and never logged where a seller can read it** — a leaked
  proxy maximum is the whole mechanism defeated.
- **Buyer protection.** A win creates an order under the existing rules;
  settlement goes through the frozen ledger. A non-delivering seller falls under
  the same returns path as any other order — live is not a separate dispute
  regime.
- **Seller self-bidding (shill) is refused structurally**, not by policy: the
  seller's own accounts and store members cannot be qualified bidders on their
  own lot. This mirrors F-39's finding that identity is not the same as
  entitlement.
- **Every bid is append-only** with the room state as it stood. Without that
  snapshot, "the price was different then" is unfalsifiable — the same argument
  that put published odds on every wheel spin.
- **A reserve price is declared before the lot opens** or not at all. A reserve
  revealed late is a fabricated "was", and C-12's substantiated-discount guard
  applies to any strikethrough shown on a live lot exactly as it does elsewhere.

---

## 8. Seller gating, moderation, recordings

- **Gating.** Going live is an admin-granted capability, not a self-serve
  toggle. Minimum: a verified store, a PH origin address (F-31), measured stock
  for the lots being shown (F-30), and agreement to the live conduct terms.
- **Moderation.** Chat needs per-room mute, per-user ban, a slow mode, and a
  hard kill that ends the stream and the lot together. A kill must settle or
  void every open lot — never leave money in flight.
- **Recordings.** A recording is evidence, so retention is a ruling, not a
  default: how long, who may view it, and whether a buyer can cite it in a
  dispute. Takedown must remove the public recording while preserving whatever
  the dispute window requires.

---

## 9. Secrets

**Stream keys and provider tokens never appear in this repository, in chat, in
a log line, or in an API response.** The database stores a **reference**
(`streamKeyRef`), and the key itself is resolved at the moment of use from the
secret store — the same pattern `ubid-shopify/secrets.ts` already uses for
Shopify tokens, where an unset or malformed key is an error rather than a silent
fallback to plaintext. A stream key is a broadcast credential: anyone holding it
can transmit as that seller.

---

## 10. Phases

Each phase states **reuse / adapt / build**, and each is demonstrable on its own.

### L0 · Foundations — session model and the fake provider
- **Reuse** `ubid-engagement` flags (fail closed, default OFF); the append-only
  ledger pattern; `ubid-schema-guard` for the migration.
- **Adapt** `ubid-groupbuy`'s state machine and `RefundNotPayable` discipline —
  the closest existing analogue to a timed commercial event.
- **Build** `live_session` and `live_lot` tables, the `LiveProvider` interface,
  and `FakeLiveProvider` looping a local file.
- **Done when** a session can be created, started, and ended against the fake,
  with no provider account in existence.

### L1 · The room — WebSocket service and chat
- **Reuse** the SSE routes' auth approach; the existing session/customer model.
- **Adapt** `ubid-wanted`'s abuse caps — `AFTER INSERT` triggers, because a
  `BEFORE` row trigger cannot see its own statement's rows.
- **Build** the standalone WS service, room join/leave, chat with rate limits,
  replay-on-reconnect, and the moderation verbs.
- **Done when** two browsers chat in a room, a muted user cannot post, and a
  reconnect inside the window loses nothing.

### L2 · Buyer and seller surfaces
- **Reuse** `/ph/live`'s existing `ComingSoon` as the entry point; the storefront
  design system; the vendor dashboard's offer pickers.
- **Adapt** `VideoRail` for the browse rail — noting it currently renders images
  and will need a real player.
- **Build** the player (HLS, with the fake provider's loop behind it), the live
  room UI, the seller go-live screen, and the admin gating screen.
- **Done when** a seller goes live against the fake and a buyer watches the loop
  with working chat.

### L3 · Auctions — the server-authoritative engine
- **Reuse** `ubid-ledger`'s integer money; the `pg_advisory_xact_lock` pattern
  proven against a real race; `ubid-price-history` for any "was" shown on a lot.
- **Adapt** `ubid-bargain`'s mandate idea for seller floors and reserves.
- **Build** lots, bids, proxy bidding, the soft close, the delay cushion, and
  the full trust rules in §7.
- **Done when** a scripted race of N concurrent bidders produces exactly one
  winner, with a naive implementation as the control proving the race is real —
  and the lot refuses to open while the cushion is unconfigured.

### L4 · Settlement, and the wall
- **Reuse** the existing order creation, F-30/F-31 shipping gates, PH VAT
  governance (which still refuses until a policy is ruled).
- **Adapt** group buy's refund-obligation record.
- **Build** win → order, unpaid-win handling, and seller payout routing.
- 🔑 **This phase cannot complete.** Capture needs Xendit, which is parked. The
  honest output is a settlement path that creates real obligations and **refuses
  to fake a capture** — exactly as `dischargeObligation` already throws
  `RefundNotPayable` rather than pretend. Everything up to the credential
  boundary is provable; the boundary itself is named, not papered over.

### L5 · The provider spike — last, deliberately
- **Reuse** the `LiveProvider` interface unchanged. If it needs changing to fit
  a real provider, that is the finding.
- **Build** one real adapter behind the same interface, and run the §2.2
  protocol against each candidate from Manila.
- **Done when** the six measurements exist for each candidate with the date
  taken, `T_extend` is set from the measured p95, and the fake still passes the
  entire suite.

---

## 11. Owner decisions this phase will need

Recorded here so they are visible before work starts, not discovered mid-build.

1. **Provider**, after L5 produces numbers. No default proposed.
2. **Recording retention** and who may view one in a dispute.
3. **Auction increments and reserve policy** — and whether reserves are
   permitted at all.
4. **Unpaid-win penalty** — what happens on a second offence.
5. **Live commission rate** — the production commission rate is already an open
   decision on the master roadmap; live does not get to invent its own.
6. **PH consumer and promotion law for live auctions**, which has not been
   researched. It sits beside the same unanswered question for prize wheels.

---

## 12. What this does not do

- It does not build video. It does not build ingest, transcode, packaging or a
  CDN, and none of those run on `tradingvalidator2`.
- It does not take payment. L4 stops at the credential boundary by design.
- It does not assume a latency number, a price, or a cushion value. Each is
  blank until measured, and the auction refuses to open rather than default one.
