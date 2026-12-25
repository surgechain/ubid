# ADR-011 · Notifications — reaching a buyer, a seller, and an operator

- **Status** **DESIGN ONLY — no owner rulings yet.** No code, no schema, no
  credentials, no send. Every ruling in §6 is open.
- **Date** 2026-12-25
- **Supersedes nothing.** Extends F-18 (Notifications), which until now read only:
  `notification_provider` = `local`, 0 notifications ever sent, no email provider
  configured (`docs/ubid/UBID-MASTER-ROADMAP.md` L974–982).
- **Lane rule** Stage 1 Payments stays parked at `ae0a087a`. Nothing here touches the
  frozen money core. Nothing here requires Xendit or J&T credentials.
- **Method** Read-only against the committed tree and the live production database
  (`DATABASE_URL`, `postgres://mercur@localhost:5432/mercur`), `SELECT` only. No
  notification sent, no email sent, no row written, no service restarted. Every claim
  carries a file:line or a query; nothing is inferred from framework documentation.

---

## 1. What was actually audited

### 1.1 What Medusa 2.18.0 and Mercur already ship — reuse, do not rebuild

| Capability | Where | State |
|---|---|---|
| Notification module (`Modules.NOTIFICATION`) | `@medusajs/notification@2.18.0` | ✅ installed, loaded by framework default |
| Data model `notification` / `notification_provider` | live schema, 19 + 7 columns | ✅ migrated, live |
| Provider interface | `AbstractNotificationProviderService` — **one method, `send(notification)`** | ✅ exists |
| Channel-routed provider registry | `@medusajs/notification/dist/loaders/providers.js` L75, L95–105 | ✅ one provider per channel, enforced |
| **Idempotency** | `CREATE UNIQUE INDEX "IDX_notification_idempotency_key_unique" ON notification (idempotency_key) WHERE deleted_at IS NULL` | ✅ built in |
| Delivery audit trail | `notification.status ∈ {pending,success,failure}`, `external_id`, `provider_data` | ✅ built in |
| Duplicate-channel guard | `providers.js` L95–105 — throws `Multiple providers are configured for the same channel: <ch>` | ✅ |
| Auto-disable of de-registered providers | `providers.js` L78–87 | ✅ |
| **SendGrid provider** | `node_modules/.bun/@medusajs+notification-sendgrid@2.18.0+*` + `@sendgrid+mail@8.1.6` | ✅ **already installed, unconfigured** |
| Local/log provider | `@medusajs/notification-local@2.18.0` | ✅ installed, registered, inert (§1.3 F-38) |
| Order-confirmation subscriber | `apps/api/node_modules/@medusajs/medusa/dist/subscribers/configurable-notifications.js` | ⚠️ exists; **cannot fire** (§1.3 F-39) |
| Event bus (Redis) | `apps/api/medusa-config.ts` → `event-bus-redis` | ✅ **running** — subscribers are real infrastructure here, not a plan |
| Subscriber pattern, proven in uBid | `apps/api/src/subscribers/{price-proposal-consume,ubid-payment-event,storefront-cache-revalidate}.ts` | ✅ three in production |
| Working HTML-email composition | `packages/core/src/workflows/seller/steps/send-invitation-email.ts` L58–70 (`content: { subject, html }`) | ✅ reference implementation |
| Admin notification bell UI | `packages/admin/src/components/layout/notifications/notifications.tsx` | ✅ shipped |
| Seller Center notification bell UI | `packages/vendor/src/components/layout/notifications/notifications.tsx` | ✅ shipped |
| Vendor feed API | `packages/registry/src/vendor-notifications/api/vendor/notifications/route.ts` L18 | ✅ exists (reads `channel: "seller_feed"`) |
| Buyer↔seller messaging module | `packages/registry/src/messaging/**` — models, admin/vendor/store APIs, SSE, rate limit, content filter | ✅ substantial, already built |
| Credential-gated bootstrap precedent | `apps/api/src/modules/ubid-fulfillment/bootstrap.ts` (ADR-010 F-34) | ✅ pattern to copy |

**Conclusion, matching ADR-010 §1.1's: uBid needs no notification data model, no
provider abstraction, no email transport, no idempotency layer, no delivery audit log,
and no admin or Seller Center UI of its own. The gap is a registered provider, a
subscriber on the events this build actually emits, a template decision, and consent.**

What the module does **not** provide, verified against the live schema: templating,
preferences, consent, suppression. `notification` has no consent column and there is no
preferences table.

### 1.2 🔑 The structural fact this lane depends on

ADR-010 §1.2 established it and it still holds: `order_order_seller_seller` = 111 links /
111 distinct orders / 4 sellers / **0 orders spanning more than one seller**. A
multi-seller cart is already split into one order per seller.

For shipping that was a gift. **For notifications it is a multiplier.** `order.placed` is
emitted once with an **array** of N orders
(`packages/core/src/workflows/cart/workflows/complete-cart-with-split-orders.ts`
L564–566, L574–579), so a naive buyer handler sends three "your order is confirmed"
emails for one three-seller checkout. The order *group* is the correct buyer-facing unit
and the order the correct seller-facing one — but see §1.4(a): the group event in this
build is not subscribable as the prior findings assumed.

### 1.3 🚨 What the audit found broken — all credential-free to fix

**🚨🚨 F-38 · The only registered provider is a stub that logs and reports success.**
`grep -c -i notification apps/api/medusa-config.ts` → **0**. No notification module is
declared, so `defineConfig` injects the framework default
(`node_modules/.bun/@medusajs+utils@2.18.0+*/…/dist/common/define-config.js` L222–236):
`@medusajs/medusa/notification-local`, id `local`, `channels: ["feed"]`. The database row
matches byte for byte:

```
 id   | handle | name  | is_enabled | channels |         created_at         |         updated_at
------+--------+-------+------------+----------+----------------------------+----------------------------
local | local  | local | t          | {feed}   | 2026-09-02 10:32:10.813+00 | 2026-09-02 10:32:10.813+00
```

`local` is **not a misconfigured email provider** — it is registered on a channel no
caller in this codebase ever uses, so every `channel: "email"` request resolves to no
provider at all. Its `send()`, in full
(`@medusajs/notification-local@2.18.0/dist/services/local.js` L11–20), writes one
`logger_.info` line and returns `{}`. It sends nothing, to no one, ever. `updated_at ==
created_at` to the millisecond: the provider set has not changed since the database was
created. This is precisely the failure mode ADR-010's F-34 bootstrap discipline was built
to prevent — a simulator sitting silently in front of real users, reporting success.

**🚨🚨 F-39 · Nothing is wired to the events this build emits. This, not the provider, is
why the table is empty.** Medusa ships an order-confirmation subscriber
(`apps/api/node_modules/@medusajs/medusa/dist/subscribers/configurable-notifications.js`
L8–19) keyed on:

```js
{ event: "order.created", template: "order-created-template",
  channel: "email", to: "order.email", resource_id: "order.id", … }
```

Two independent mismatches stop it, **both confirmed directly rather than taken on
report**:

1. **Event name.** Mercur's split-order checkout emits `OrderWorkflowEvents.PLACED` =
   `"order.placed"` (`@medusajs/utils/dist/core-flows/events.js` L138) at
   `complete-cart-with-split-orders.ts` L574–579. `grep -rn "order\.created"
   packages/core/src apps/api/src` returns **only two `order.created_at` field names** in
   review query-configs. **`order.created` is never emitted in this build.**
2. **Payload shape.** Even on a name match, the data is an array built by `transform`
   (L564–566): `createdOrders.map((order) => ({ id: order.id }))`.
   `pickValueFromObject("order.email", payload)` cannot resolve a recipient from
   `[{ id }, …]`.

The consequence is sharper than "no provider". `createNotifications_` writes the
notification row inside a committed transaction *before* attempting delivery and flips it
to `failure` in a `finally`. Had a send ever been attempted for the 111 orders, the table
would hold **111 rows with `status = 'failure'`**. It holds **0** against **111 orders,
all 111 with an email address**. **`createNotifications` has never been called in
production.**

> **The operative consequence for this ADR.** Registering a provider is necessary and
> **not sufficient**. Configuring SendGrid tomorrow, with everything else unchanged,
> would send **exactly zero order confirmations**. F-18's success metric needs two
> changes, not one, and F-18's evidence line names only the first.

**🚨 F-40 · Both existing `createNotifications` call sites are broken today.** There are
exactly two in the monorepo, and both request `channel: "email"`:

- `packages/core/src/workflows/seller/steps/send-invitation-email.ts` L58 — the
  `NOT_FOUND` throw propagates, so **every seller-invitation workflow fails at the email
  step**. 45 sellers exist; whatever created them did not come through this path.
- `packages/registry/src/messaging/subscribers/message-notification.ts` L101 — wrapped in
  `try/catch` → `logger.warn`. **Silent.** Worse, the subscriber burns its Redis throttle
  (`notify:${conversation_id}:${recipient_id}`, `THROTTLE_TTL_SECONDS = 900`, L15–29)
  *before* attempting the send, so the failure is also rate-limited for 15 minutes.

**🚨 F-41 · `seller_feed` has a UI, a route, and no writer.** `grep -rn "seller_feed"`
across `packages/` and `apps/` returns exactly **one** hit — the vendor route's read
filter (`vendor-notifications/api/vendor/notifications/route.ts` L18,
`filters: { channel: "seller_feed", to: seller.id }`). Nothing in the monorepo ever writes
one. The shipped Seller Center notification bell is structurally, permanently empty.

**🚨 F-42 · No phone number exists anywhere, so SMS and Viber have no addressee —
independent of transport.**

```
customer:      216 rows,  0 with a phone
seller:         45 rows,  0 with a phone
order_address: 222 rows, 222 non-null phones, 2 DISTINCT VALUES
```

The two values are `1` (×218) and `123456` (×4). This is seed data, consistent with
roadmap F-32. There is no real phone number in this system and no durable per-account
phone field being populated at all.

**🚨 F-43 · No consent artefact of any kind.**
`grep -rlnE "newsletter|consent|opt-?in|optIn|unsubscribe|marketing" apps/storefront/src`
→ **no matches**. No consent UI, no preference centre, no opt-out link, no privacy-notice
surface. No consent column in `notification`, no preferences table, and Medusa's module
supplies no suppression concept to inherit. Of 216 customers, not one has a recorded
contact preference, **because there is nowhere to record one**. Separately,
`grep -cE "SENDGRID|RESEND|SMTP|MAIL|TWILIO|NOTIF|VIBER" apps/api/.env` → **0**: no
sender identity, no API key, no domain. Nothing to revoke, nothing to leak.

**⚠️ F-44 · The shipping lane emits no event-bus events, so ADR-010 §7's "RTS ⇒ seller
notified" is half-met.** ADR-010 Phase A and Phase B are genuinely built and the shipment
lifecycle really runs — but entirely *inside the database*. The only `emit` anywhere
under `apps/api/src` is the payments webhook:

```
apps/api/src/api/ubid/payments/webhook/[provider]/route.ts:86  const events = req.scope.resolve(Modules.EVENT_BUS)
apps/api/src/api/ubid/payments/webhook/[provider]/route.ts:87  await events.emit({
```

There is no `ubid.shipment.*` event and no subscriber for one. ADR-010 §7's failure
matrix already asserts **"RTS ⇒ seller notified and stock decision recorded"**. The stock
decision is recorded. **The seller is not notified, and today cannot be.**

### 1.4 ⚠️ Where this audit corrects the prior findings document

The F-18 findings doc is accurate on every load-bearing claim above, each of which was
re-verified here rather than copied. Three of its secondary claims are wrong, and one
matters:

**(a) 🚨 The order-group event is not subscribable as described — and it is a *third*
mismatch, not an escape hatch.** The findings doc proposes the order group as the
buyer-facing unit on the grounds that `order-group.created` is emitted alongside
`order.placed` and that `order-group.placed` is already in a working subscription list.
Both halves are wrong:

- `complete-cart-with-split-orders.ts` L580–584 emits `OrderGroupWorkflowEvents.CREATED`,
  which `packages/core/src/workflows/events.ts` L16 defines as **`"order_group.created"`**
  — underscore, and `created`.
- `apps/api/src/subscribers/price-proposal-consume.ts` L36 subscribes to
  `["order.placed", "order-group.placed"]` — **hyphen, and `placed`**.

`grep -rn "order-group.placed\|order_group.created"` across `packages/` and `apps/`
returns the emit site and that one subscription, which do not match. **Nothing in this
build subscribes to the emitted order-group event, and the second key of
`price-proposal-consume`'s subscription is dead** — only `order.placed` fires it. So
ruling 8 (buyer-facing unit for a split cart) cannot be settled by "subscribe to the
group event that already works": there is no such working subscription. The group event
*is* emitted and *is* a single `{ id }`, so it remains the right answer — but reaching it
is new subscriber work, and a `order-group.placed` typo is already in production proving
how this fails silently.

**(b) The `order_address` phone breakdown is wrong; the conclusion is not.** The findings
doc reports `1…` ×134, `123…` ×4 and a `ph` value ×84. The actual distribution is `1`
×218 and `123456` ×4. Two distinct values across 222 rows either way; F-42 stands.

**(c) The frozen-lane citation conflates C-4 with C-7.** The findings doc attributes
"`b4c9af63`, 28/28" to C-7. Per the roadmap that evidence belongs to **C-4 · Automated
Bargaining Engine** (L243–249); **C-7 · Deal Check V1 buyer surface** (L268–276) is
evidenced by `DealCheck.tsx` wired at `ProductDetailsHeader.tsx:190`. All three of C-3,
C-4 and C-7 are `PROVEN / FROZEN`. The dependency claim survives the correction and is
restated correctly in §4.3.

---

## 2. The provider abstraction — do not invent one

`AbstractNotificationProviderService` declares **one method**: `send(notification)`.
Channel routing, the one-provider-per-channel guard, idempotency, status transitions,
`external_id`/`provider_data` capture, and automatic disable of de-registered providers
all live in the module service and its loader (§1.1). The conclusion and the reasoning are
ADR-010 §2's, transferred without modification: **uBid implements providers, it does not
design a notification framework.** A second channel, and a later swap of email vendor,
cost one provider entry each behind an unchanged interface.

What the interface deliberately does **not** give you, and what therefore has to come from
somewhere: **templating** (§5), **preferences**, **consent**, **suppression** (§6 ruling 1).

---

## 3. Lifecycle map

```
event on the Redis bus  (order.placed · order_group.created · order.fulfillment_created ·
                         order.fulfillment_canceled · order.return_received ·
                         seller.* · product.* · messaging.message.created ·
                         ubid.payment_event.received)
   │
   ▼
subscriber  (apps/api/src/subscribers/*.ts — three already in production)
   │   ├─ resolve audience: buyer (order group) / seller (order) / operator
   │   ├─ 🚨 CONSENT GATE — does not exist today (F-43). Marketing classes must
   │   │   refuse here, before the provider is reached, not after.
   │   └─ build idempotency_key from durable facts, never a clock or counter
   ▼
createNotifications({ to, channel, template | content, data, idempotency_key })
   │
   ├─ no provider for channel ────────► MedusaError NOT_FOUND, raised
   │                                    ⚠️ today this is EVERY email send (F-38)
   ├─ duplicate idempotency_key, prior success ──► skipped, no second send
   ├─ duplicate idempotency_key, prior failure ──► retried
   └─ row written `pending` in a COMMITTED transaction, then:
        │
        ▼
      provider.send(notification)
        ├─ success ──► status `success`, external_id + provider_data persisted
        └─ throws  ──► status `failure` in a `finally` — the attempt is never lost
```

**The branch that matters.** The row is committed *before* delivery is attempted, which
is why `notification = 0` is proof of "never called" rather than "called and failed"
(§1.3 F-39). Any uBid design must preserve that property: a notification uBid decided to
send must leave a row even when sending fails.

---

## 4. The notification matrix — what uBid notifies on, and to whom

### 4.1 What the event bus actually carries today

Emitted by `packages/core/src` (`grep -rn "eventName:"`): `cart.updated`, `order.placed`,
`order_group.created`, `order.canceled`, `order.fulfillment_created`,
`order.fulfillment_canceled`, `order.return_received`, `seller.created/approved/
suspended/unsuspended/terminated/unterminated/updated/deleted`,
`seller-member.created/updated/deleted`, `member-invite.created/accepted`,
`offer.created/updated/deleted`, `product.created/published/rejected/change_requested`,
`product-attribute.*`. Plus uBid's own `ubid.payment_event.received`
(`apps/api/src/api/ubid/payments/webhook/[provider]/route.ts` L86–88).

`order.placed` is **proven live** — `price-proposal-consume.ts` L36 subscribes to it and
runs in production. That is the order-confirmation hook, and it needs no new emission.

### 4.2 The matrix

Legend — **E** = the event exists on the bus · **S** = the state exists but **no event is
emitted** · **N** = neither; blocked on another lane.

| # | Trigger | Source | Audience | Channel | Hook |
|---|---|---|---|---|---|
| 1 | **Order placed** | `order.placed` — `complete-cart-with-split-orders.ts` L574 | **Buyer** | email | **E** — the F-18 success metric. One per *group*, not per order (§1.2, §1.4a, ruling 8) |
| 2 | **New order to fulfil** | `order.placed` | **Seller** | email + `seller_feed` | **E** — 111 orders, 0 fulfillments; the seller has never been told an order arrived |
| 3 | **Order placed** | `order.placed` | **Operator** | `feed` | **E** — distinct channel name required from the first config (ruling 7) |
| 4 | **Fulfilment created / AWB issued** | `order.fulfillment_created` | **Buyer** | email | **E** (unexercised: `fulfillment` = 0) |
| 5 | **Fulfilment cancelled** | `order.fulfillment_canceled` | **Buyer** | email | **E** (unexercised) |
| 6 | **Shipped / in transit** | `ubid_shipment_event` → `process.ts` | **Buyer** | email (+SMS) | 🚨 **S** — §4.4 |
| 7 | **Out for delivery** | `OUT_FOR_DELIVERY` | **Buyer** | SMS ≫ email | 🚨 **S** — and SMS has no addressee (F-42) |
| 8 | **Delivered** | `DELIVERED` | **Buyer** | email | 🚨 **S** — also ADR-010 §6 ruling 4's candidate payout-hold trigger |
| 9 | **Failed delivery / RTS** | `FAILED_DELIVERY` | **Buyer + Seller** | email + SMS | 🚨 **S** — ADR-010 §7 **already asserts** "RTS ⇒ seller notified" (F-44) |
| 10 | **Return received** | `order.return_received` | **Buyer** | email | **E** |
| 11 | Proposal countered | `COUNTER` — `dealcheck.ts` L149–158 | Buyer | — | **synchronous** — the buyer already sees `CONSUMER_COPY.COUNTER`. None needed. |
| 12 | Proposal declined | `DECLINE` — `dealcheck.ts` L160–166 | Buyer | — | **synchronous**. None needed. |
| 13 | 🚨 **Escalated proposal resolved by a human seller** | `ESCALATE` — `dealcheck.ts` L167–172 | **Buyer** | email | 🚨 **S** — §4.3, the hardest dependency on the board |
| 14 | 🚨 **Escalated proposal awaiting the seller** | same | **Seller** | email + `seller_feed` | 🚨 **S** — the seller is never told a buyer is waiting (§4.3) |
| 15 | **Negotiated-price entitlement expiring** | `entitlement_expires_at` — `ubid-proposals/repo.ts` L47–53 | **Buyer** | email | 🚨 **S** — a silent expiry is a wasted entitlement |
| 16 | Proposal expired / withdrawn / sold out | `ubid-proposals/types.ts` | Buyer | email | **S** |
| 17 | **Seller invitation** | `invite-seller.ts` L13 | **Seller** | email | ⚠️ **E, and throwing today** (F-40) |
| 18 | **Seller approved / suspended / terminated** | `SellerWorkflowEvents.*` | **Seller** | email + `seller_feed` | **E** — a terminated seller is currently never told |
| 19 | **Product published / rejected / change requested** | `ProductWorkflowEvents.*` | **Seller** | `seller_feed` | **E** — the import-review loop is mute |
| 20 | **New message in a conversation** | `messaging.message.created` | Buyer or Seller | email | ⚠️ **E, and silently failing** (F-40) |
| 21 | Payment captured / failed | `ubid.payment_event.received` | Buyer | email | **E** — but F-9 parked; 0 ledger entries |
| 22 | Payout paid / failed | `PAYOUT`, `PAYOUT_FAILED` | Seller | email | **N** — `docs/ubid/ADR-008-payments-ledger-payouts.md` L53: *"There is no `payout.requested` event."* **F-10 parked.** |
| 23 | Refund issued | `REFUND` ledger type | Buyer | email | **N** — F-9 / F-14 |
| 24 | Wanted post answered (D-1) | — | Buyer + Seller | email | **N** — the item F-18 gates |
| 25 | Watchlist / price-drop (D-6, D-7) | `ubid_price_history` — **3,454 rows ✅** | Buyer | email | **N** — C-12 data is accumulating with no way to deliver it |
| 26 | Saved-search hit (D-9) | — | Buyer | email | **N** — also needs F-11 |

**Buildable against events that already exist, with no new emission: #1–5, 10, 17–20.**
That is the whole of ordinary commerce plus the seller lifecycle, and it closes F-18's
stated success metric.

### 4.3 🚨 The ESCALATE path — F-18 is a dependency of the FROZEN Comparison lane

`apps/api/src/lib/ubid-bargain/dealcheck.ts` L167–172, quoted exactly:

```js
  // ESCALATE: left OPEN for a human seller (the ADR-005 path). Deliberately
  // indistinguishable from a decline to the buyer, in body and in timing.
  await record(knex, { ...base, decision: "ESCALATE", rule: d.rule })
  return { outcome: "NO_DEAL", amount: null, effective_price: pc.effective,
    price_proposal_id: buyerVersion.id,
    message: CONSUMER_COPY.NO_DEAL(peso(pc.effective)) }
```

The buyer is deliberately told **"no deal"** — the escalation is concealed from them by
design, in body *and in timing*, so a mandate's existence cannot be inferred from a
response. The proposal is nonetheless left `OPEN` for a human seller. **There is
therefore no in-band channel by which the buyer can ever learn that the seller accepted.**
The storefront will not tell them; it already told them no, so they have no reason to
return and look.

ESCALATE is not an edge case. `ubid-bargain/engine.ts` reaches it on two live rules —
`no_delegated_authority` (L78, `!m || m.authority_mode === "none"`) and `mandate_paused`
(L81, `m.status !== "active"`). **Both are the default state of any seller who has not set
a bargaining mandate.**

**Does C-3/C-7 (frozen) really depend on F-18? Stated plainly: yes, but F-18 alone does
not repair it.** The honest version is narrower and worse than "F-18 blocks C-3/C-7":

- **The claim is correct.** `C-3 · PriceProposal V1` (roadmap L232–239, `PROVEN / FROZEN`,
  `75115ee8`, 34/34), `C-4 · Automated Bargaining Engine` (L243–249, `PROVEN / FROZEN`,
  `b4c9af63`, 28/28) and `C-7 · Deal Check V1 buyer surface` (L268–276, `PROVEN / FROZEN`)
  are all frozen, and the human-seller half of ADR-005 cannot complete a round trip
  without an out-of-band message. The frozen assertions do not catch this because they
  test **the refusal**, not the round trip.
- **But the gap is wider than notifications, and this ADR will not pretend otherwise.**
  A seller-side surface is missing too. `grep -rln "price-proposal|priceProposal"
  packages/vendor/src` returns **no files** — there is a vendor API
  (`apps/api/src/api/vendor/price-proposals/route.ts`) and **no Seller Center UI at all**.
  On the buyer side `GET /store/price-proposals` exists
  (`apps/api/src/api/store/price-proposals/route.ts` L31) but the only storefront route
  that would surface it, `apps/storefront/src/app/[locale]/(main)/make-an-offer`, is the
  `ComingSoon` stub recorded in C-3's own open ruling. So **an escalated proposal is today
  invisible to both parties**: the seller is never shown that a buyer is waiting
  (matrix #14), and the buyer is never told if they accept (matrix #13).

> 📌 **This contradicts the roadmap, which should be amended separately — not by this
> document.** F-18 reads `Depends on —` and scopes its blast radius to "D-1, D-6, D-7,
> D-9 — four of the ten Demand items" (L978, L982). **C-3/C-4/C-7 belong in that note
> too.** Per the amendment rule, the roadmap edit is a separate act from this ADR; this
> ADR is DESIGN ONLY and changes nothing outside itself.

### 4.4 🚨 The shipping lane does not emit notifiable events

Worth stating precisely because it is easy to assume otherwise from ADR-010's
implementation record. The lifecycle `inbox.ts → process.ts → repo.ts` verifies a carrier
event, persists it to `ubid_shipment_event`, and transitions `ubid_shipment` state — and
emits **no event-bus event at all** (F-44). Matrix rows **6–9 therefore cannot be hooked
today**; they need an `events.emit` at the state transition in `process.ts`. Small,
credential-free, real work, and not what ADR-010 left behind.

Two further consequences: `ubid_shipment` = 0 and `ubid_shipment_event` = 0, so shipping
notifications have **no production data to test against**, only the mock carrier; and
`fulfillment` = 0, so rows 4/5 are equally unexercised — though their *events* at least
exist, which rows 6–9's do not.

---

## 5. Email bodies — hosted templates or repo-rendered HTML

**Medusa 2.x ships no template engine.** `SendgridNotificationService.send`
(`@medusajs/notification-sendgrid/dist/services/sendgrid.js` L33–45) offers exactly two
mutually exclusive modes, and says so in a comment:

```js
if ("content" in notification && !!notification.content) {
    mailContent = { subject: notification.content?.subject, html: notification.content?.html }
} else {
    // we can't mix html and templates for sendgrid
    mailContent = { templateId: notification.template }
}
```

So either (a) `template` is a **SendGrid-hosted dynamic template id** — the body lives in
SendGrid's UI, outside git, outside review, and outside the restore proven in
`PRESERVATION.md`; or (b) uBid renders `subject`/`html` itself and passes `content`, as
`send-invitation-email.ts` L66–69 already does.

Note that `message-notification.ts` L103 and `configurable-notifications.js` L11 both use
mode (a), with ids (`messaging-new-message`, `order-created-template`) that **exist
nowhere** — not in the repo, and not in any SendGrid account uBid owns. Mixing is
impossible per message, but the *choice* may differ by message class.

---

## 6. ⚖️ Rulings owed before implementation

**None of these has been ruled. This ADR records them; it does not answer them.**

1. 🚨 **Consent and lawful basis — the big one, and F-18's own `Do not cross`
   ("Consent first, always").** Under RA 10173 (Data Privacy Act of 2012) and its IRR,
   consent must be **freely given, specific, informed, and evidenced**, and withdrawal
   must be as easy as granting it and must take effect. **This build has no consent
   artefact of any kind** (F-43) and **Medusa's notification module supplies none** —
   verified against the live schema, not assumed. So this is not a configuration choice:
   either uBid builds a consent record (what was consented to, when, which version of the
   notice, by what act) that survives the `PRESERVATION.md` restore, or it cannot
   demonstrate the state of consent for any data subject. Sub-rulings the owner owes:
   lawful basis per message class; whether ESP-side suppression suffices (it likely does
   **not** — uBid must be able to *demonstrate* consent, not ask a vendor); where the
   privacy notice lives, given the storefront has none; data-processing agreements and
   acceptable jurisdictions for processors (SendGrid is US); and NPC registration if
   thresholds are met. Transactional mail is defensible on contractual necessity and
   could ship first; **the four Demand items F-18 exists to unblock cannot.**
   ⛔ The consent model is not designed in this document.
2. **Provider.** SendGrid is **already installed** — `@medusajs/notification-sendgrid@2.18.0`
   plus `@sendgrid/mail@8.1.6`, verified present in `node_modules`, **zero new
   dependencies**. Resend or SES each cost one provider class against a one-method
   interface (~60 lines) plus code uBid then owns. Medusa Cloud Email is present in the
   package but **unavailable** — it requires a Medusa Cloud `environment_handle` and uBid
   is self-hosted. The question is therefore not "which is best" but **"is there a reason
   not to take the one already in the tree?"**, given §2 makes it replaceable later behind
   an unchanged interface. Counter-arguments the owner should weigh: hosted templates sit
   outside git (§5), and SendGrid is Twilio-owned — the same vendor as the SMS question,
   which is either convenience or concentration risk.
3. **Channels for V1 — email only, or email + SMS + Viber. This is a Philippine
   marketplace and the asymmetry with the EU is real:** SMS is near-universal and trusted
   for transactional delivery updates, Viber has deep PH penetration where WhatsApp does
   not, and transactional email open rates are materially lower here than in the EU.
   **But uBid cannot send an SMS to anyone today, and the reason is not the transport**
   (F-42: 0/216 customers, 0/45 sellers, 2 distinct seed values across 222 order
   addresses). The ruling decomposes into three, and only the first is about messaging:
   (i) is SMS/Viber in V1 scope, given email alone closes F-18's success metric;
   (ii) **where does a verified phone number live, and who verifies it** — `customer.phone`
   is unused, `seller` has no address columns at all (ADR-010 F-31), and an unverified
   phone is both a delivery failure and an abuse vector, so verification is a flow, a rate
   limit and a cost per attempt; (iii) which PH aggregator, with Globe/Smart A2P and
   sender-ID registration and per-segment pricing — **commercial facts this audit did not
   verify and this ADR will not invent**, the same discipline ADR-010 §4 applied to J&T.
   ⛔ **Viber is explicitly not designed here**: a Business Messages account, a
   template-approval process, and a per-message commercial agreement, none of it verified.
4. **Sender identity and domain.** Which domain sends — the roadmap records
   `ubid.surgechain.io` as `UBID_APP_URL` (`apps/api/src/lib/ubid-shopify/config.ts` L41),
   and transactional mail from a subdomain of a *different* product's domain is a
   deliverability and trust problem. Whether to use a dedicated sending subdomain
   (`mail.` / `notifications.`) so a reputation incident cannot take the apex domain down
   with it. **SPF, DKIM and DMARC are non-optional** — Gmail and Yahoo both require
   authenticated mail for bulk senders, and without DKIM on the sending domain uBid's
   first order confirmation lands in spam and the success metric reads as a delivery
   failure. And **reply-to**: does a buyer's reply reach a human? In a marketplace with an
   unresolved buyer-protection story (F-14), a no-reply order confirmation is a support
   decision, not a technical one.
5. **Transactional vs marketing separation.** The §4.2 matrix already straddles the line:
   #1–10 and #13–21 are transactional (sent on a buyer's own action; **must not** carry an
   unsubscribe that could suppress an order confirmation), while #24–26 are
   marketing/solicited-commercial — and those are *exactly* the Demand items F-18 is
   ranked #3 to unblock. Owner must rule on: separate sending subdomains, so a price-drop
   complaint rate cannot suppress order confirmations; separate provider entries and API
   keys, so marketing volume cannot exhaust a transactional quota; and whether the
   template-source choice of §5 may differ by class (repo-rendered transactional, hosted
   marketing is defensible). All three are hard to retrofit once reputation is established
   on one domain.
6. **Frequency policy.** F-18 names it as a required ruling and **nothing in this build
   implements one** — the only throttle anywhere is messaging's 15-minute per-conversation
   Redis key (F-40). D-7 price-drop alerts against **3,454 and growing**
   `ubid_price_history` rows is a mail-bomb without a cap.
7. **Channel names, fixed at the first config write.** `validateProviders` **throws** on
   two providers claiming one channel (`providers.js` L95–105), so buyer-`email`,
   `seller_feed` and an operator `feed` must be distinct from the first write. Cheap now,
   a migration later. This is also where F-41 gets closed: `seller_feed` needs a writer.
8. **Buyer-facing unit for a split cart.** One email per order group, or one per
   seller-order. A three-seller cart otherwise sends three confirmations for one checkout
   (§1.2). ⚠️ Note §1.4(a): the group event is `order_group.created` and **nothing
   currently subscribes to it**, so this ruling costs a new subscriber either way.
9. **Fail-closed or fail-open.** Adopt ADR-010 F-34's bootstrap discipline — absent
   credential ⇒ provider not registered ⇒ every send fails **loudly** — or keep the
   framework default, a stub that logs and reports success. **Recommended regardless of
   provider**, because the current state *is* the defect F-34 was built to prevent
   (F-38).
10. **Retention of `notification.data`.** A `jsonb` column that will hold names,
    addresses and order contents indefinitely. A retention period is a ruling. NPC breach
    notification is time-bound, which quietly makes F-20 (observability — `NOT STARTED`,
    no error tracking) a prerequisite for *noticing* in time.
11. **Localisation.** The storefront is already locale-routed (`apps/[locale]/`). An
    English-only email lane silently contradicts it.

---

## 7. ✅ Work that can proceed immediately — no credentials, no ESP, no ruling

Ordered so nothing waits on an ESP contract or on ruling 1:

1. **The subscriber layer on events that already exist** — `order.placed`,
   `order_group.created`, `order.fulfillment_created`, `order.fulfillment_canceled`,
   `order.return_received`, `seller.*`, `product.*`. Matrix #1–5, 10, 18, 19. Provable
   without any credential. **This is the half F-18's evidence line omits, and without it a
   configured SendGrid still sends zero confirmations** (F-39).
2. **A capture/test provider registered for `email` in non-production**, asserting what
   *would* have been sent. This is the mock-carrier pattern ADR-010 §9 already proved
   works, and it makes the whole §3 failure matrix testable before an ESP exists.
3. **Fix the two broken call sites** (F-40) — seller invitation stops throwing, messaging
   stops warning into the void, and the throttle stops being burned before a send that
   cannot succeed.
4. **Give `seller_feed` a writer** (F-41), so the already-shipped Seller Center bell has
   something to show. Pure in-app: no ESP, no consent question, no phone number.
5. **Fix the dead `order-group.placed` subscription key** (§1.4a) — a one-line typo in
   production that silently halves `price-proposal-consume`'s trigger surface.
6. **Emit shipment lifecycle events** from `apps/api/src/lib/ubid-shipping/process.ts`
   (F-44), unblocking matrix #6–9 and closing ADR-010 §7's "RTS ⇒ seller notified".
   ⚠️ **Out of scope for this review** — another review is active in that directory; this
   ADR records the item and does not touch the file.
7. **Templates as repo-rendered HTML**, following `send-invitation-email.ts` L66–69,
   pending ruling 5's possible per-class split.
8. **Failure matrix and acceptance tests against the capture provider** (below).
9. **The consent model** — schema plus storefront and Seller Center surfaces — **on
   ruling 1 only**. It is not ESP-specific work and it blocks every provider equally,
   which is why it is listed here rather than in Phase C.

**Failure matrix, all provable without an ESP:** no provider for channel ⇒ a loud refusal,
never a silent success; duplicate `idempotency_key` with a prior `success` ⇒ skipped;
with a prior `failure` ⇒ retried; provider throws ⇒ row marked `failure`, attempt not
lost; three-seller cart ⇒ **one** buyer confirmation and **three** seller notices; send to
a withdrawn-consent address ⇒ refused **before** the provider is called; marketing send
with no consent record ⇒ refused; transactional send ⇒ **never** suppressed by a marketing
opt-out; unknown channel ⇒ raise, never fall back to `local`.

**Blocked on an ESP account and a sender domain only:** actual delivery, SPF/DKIM/DMARC
records, bounce and complaint handling, suppression sync.

---

## 8. Sequence

**Phase A (now, credential-free):** §7 items 1–8, minus item 6 while the shipping review
is active.
**Phase B (on ruling 1 — consent):** §7 item 9, then the marketing class and the Demand
hooks for D-1 / D-6 / D-7 / D-9.
**Phase C (on an ESP account and a sender domain):** real delivery, authentication
records, bounce and complaint handling, suppression sync; prove the failure matrix against
the live provider; then close F-18.
**Phase D (later, on ruling 3):** SMS behind the same channel abstraction — a new provider
entry and zero changes to anything above it. That is the test of whether §2 was adopted
correctly. It additionally requires the verified-phone model F-42 shows does not exist.

**⛔ Not in scope:** payments (parked at `ae0a087a`), payouts (ADR-008 — `payout.requested`
does not exist), COD remittance, the Demand features themselves (D-1/D-6/D-7/D-9 — this
ADR unblocks them, it does not design them), Viber, push notifications, the consent model,
the Seller Center proposal surface §4.3 shows is also missing, and the catalogue defects
F-30/F-31/F-32.

---

## 9. Evidence index

| Claim | Source |
|---|---|
| No notification module configured | `grep -c -i notification apps/api/medusa-config.ts` → **0** |
| `local` / `{feed}` is the `defineConfig` default | `node_modules/.bun/@medusajs+utils@2.18.0+*/…/dist/common/define-config.js` L222–236 |
| `local` only logs and returns `{}` | `@medusajs/notification-local@2.18.0/dist/services/local.js` L11–20 |
| 1 provider row, `local`/`{feed}`, `updated_at == created_at` | live `SELECT * FROM notification_provider` |
| 0 notifications against 111 orders, all with email | live `SELECT count(*) FROM notification` → 0; `SELECT count(*), count(email) FROM "order"` → 111, 111 |
| Idempotency is built in | `IDX_notification_idempotency_key_unique` ON `notification (idempotency_key) WHERE deleted_at IS NULL` |
| One provider per channel, enforced by a throw | `@medusajs/notification/dist/loaders/providers.js` L75, L95–105 |
| Core subscriber keys `order.created` | `apps/api/node_modules/@medusajs/medusa/dist/subscribers/configurable-notifications.js` L8–19 |
| Mercur emits `order.placed` with an ARRAY payload | `packages/core/src/workflows/cart/workflows/complete-cart-with-split-orders.ts` L564–566 (`createdOrders.map(o => ({id: o.id}))`), L574–579; `@medusajs/utils/dist/core-flows/events.js` L138 |
| `order.created` is never emitted | `grep -rn "order\.created" packages/core/src apps/api/src` → two `order.created_at` field names only |
| `order_group.created` ≠ `order-group.placed` | `packages/core/src/workflows/events.ts` L16; `apps/api/src/subscribers/price-proposal-consume.ts` L36 |
| `order.placed` works in production | `apps/api/src/subscribers/price-proposal-consume.ts` L36 |
| SendGrid already installed, zero new dependencies | `node_modules/.bun/@medusajs+notification-sendgrid@2.18.0+*`, `node_modules/.bun/@sendgrid+mail@8.1.6` |
| No templating; two exclusive modes | `@medusajs/notification-sendgrid/dist/services/sendgrid.js` L33–45 ("we can't mix html and templates") |
| Two `createNotifications` call sites, both `channel: "email"` | `packages/core/src/workflows/seller/steps/send-invitation-email.ts` L58; `packages/registry/src/messaging/subscribers/message-notification.ts` L101 |
| Messaging throttle burned before the send | `message-notification.ts` L15, L25–29 |
| `seller_feed` has no writer | `grep -rn "seller_feed" packages/ apps/` → one hit, `vendor-notifications/api/vendor/notifications/route.ts` L18 |
| ESCALATE is invisible to the buyer | `apps/api/src/lib/ubid-bargain/dealcheck.ts` L167–172; `engine.ts` L78, L81 |
| No Seller Center proposal surface | `grep -rln "price-proposal\|priceProposal" packages/vendor/src` → no files |
| Buyer proposal list exists as API only | `apps/api/src/api/store/price-proposals/route.ts` L31; `apps/storefront/src/app/[locale]/(main)/make-an-offer` is a `ComingSoon` stub |
| C-3 / C-4 / C-7 are FROZEN | `docs/ubid/UBID-MASTER-ROADMAP.md` L232–239, L243–249, L268–276 |
| Entitlement expiry is silent | `apps/api/src/lib/ubid-proposals/repo.ts` L47–53 |
| Shipping emits no events; only the payments webhook does | `grep -rn "EVENT_BUS\|eventBus\|emitEventStep\|\.emit(" apps/api/src` → `api/ubid/payments/webhook/[provider]/route.ts` L86–87 only |
| No payout event | `docs/ubid/ADR-008-payments-ledger-payouts.md` L53 |
| No phone number exists | `customer` 216/0 · `seller` 45/0 · `order_address` 222 rows, 222 non-null, **2 distinct** (`1` ×218, `123456` ×4) |
| No consent artefact | `grep -rlnE "newsletter\|consent\|opt-?in\|optIn\|unsubscribe\|marketing" apps/storefront/src` → no matches; `notification` has no consent column; no preferences table |
| No notification env vars | `grep -cE "SENDGRID\|RESEND\|SMTP\|MAIL\|TWILIO\|NOTIF\|VIBER" apps/api/.env` → **0** |
| Fail-closed precedent | `apps/api/src/modules/ubid-fulfillment/bootstrap.ts`; ADR-010 §10.1 |
| C-12 is running; shipping/proposals unexercised | `ubid_price_history` 3,454 · `fulfillment` 0 · `ubid_shipment` 0 · `ubid_shipment_event` 0 · `ubid_price_proposal` 0 · `ubid_seller_pickup_address` 0 |

**Constraints honoured:** read-only throughout; `SELECT` only; **exactly one file created**
(this one); no roadmap, code or other document modified; nothing committed; no notification
or email sent; nothing under `apps/api/src/lib/ubid-shipping/` or
`apps/api/src/api/vendor/shipping/` read into or altered by this work.
