/**
 * D-1 · The notification seam. ⛔ NOTHING HERE SENDS ANYTHING.
 *
 * D-1 was blocked on F-18 because a board nobody is told about is a board nobody
 * answers. F-18 now exists — `apps/api/src/subscribers/order-confirmation-notify.ts`
 * with `apps/api/src/lib/ubid-notifications/send.ts` behind it — so this file
 * describes, in the same vocabulary, what Wanted would ask it to deliver.
 *
 * It is deliberately pure: these functions build an INTENT and return it. They
 * resolve no notification module, read no template, and touch no channel. Three
 * things are still missing before a single message may be sent, and each one is
 * a decision rather than a line of code:
 *
 *   1. CONSENT. D-6 owns the consent model and the frequency caps, and neither
 *      exists. Mailing every seller in a department the moment a want is posted
 *      is a spam cannon aimed at the supply side uBid is trying to recruit.
 *   2. MODERATION. The abuse ruling for D-1 is open. An unmoderated post that
 *      is also a push notification is an unmoderated push notification.
 *   3. AUDIENCE. "Sellers in this department" is not defined anywhere. Deriving
 *      it from `offer` would be a guess with a blast radius.
 *
 * 🔌 WHERE F-18 HOOKS IN, when those three are answered: add a subscriber beside
 * the order-confirmation one, keyed to an event this build actually emits (the
 * dead-event mistake that file's header documents is the one to avoid here), and
 * have it call `sendWantedNotifications` — the function that does not exist yet —
 * with the intents these builders return. The route layer stays unaware of
 * channels, exactly as the order path does.
 */

import type { WantedPostRow, WantedResponseRow } from "./types"

export type WantedNotificationKind =
  /** A new post matching a seller's departments. Audience: UNDEFINED, see above. */
  | "wanted.post.created"
  /** A seller answered. Audience: the posting buyer, who asked for this by posting. */
  | "wanted.response.created"
  /** The buyer accepted or declined. Audience: the one seller concerned. */
  | "wanted.response.answered"

/**
 * What would be delivered, to whom, and why — with no channel named.
 *
 * `recipient` is an actor reference, not an address: resolving a customer id to
 * an email is `ubid-notifications`' job, and duplicating that resolution here is
 * how two code paths end up disagreeing about who a person is.
 */
export interface WantedNotificationIntent {
  kind: WantedNotificationKind
  recipient: { type: "customer" | "seller"; id: string }
  post_id: string
  response_id: string | null
  /**
   * Template data. 🔒 Note what is NOT here for a seller-bound intent: no other
   * seller's price, message or id, and no count of how many others replied. An
   * intent is a future payload, and a payload is a leak once it is rendered.
   */
  data: Record<string, string | number | null>
}

/** The buyer is told that a seller replied to their own post. */
export const intentForNewResponse = (
  post: Pick<WantedPostRow, "id" | "customer_id" | "title">,
  response: Pick<WantedResponseRow, "id" | "seller_id">
): WantedNotificationIntent => ({
  kind: "wanted.response.created",
  recipient: { type: "customer", id: post.customer_id },
  post_id: post.id,
  response_id: response.id,
  data: { post_title: post.title },
})

/** The one seller concerned is told how the buyer answered. */
export const intentForAnsweredResponse = (
  post: Pick<WantedPostRow, "id" | "title">,
  response: Pick<WantedResponseRow, "id" | "seller_id" | "status">
): WantedNotificationIntent => ({
  kind: "wanted.response.answered",
  recipient: { type: "seller", id: response.seller_id },
  post_id: post.id,
  response_id: response.id,
  data: { post_title: post.title, answer: response.status },
})

/**
 * A new post. Returns an EMPTY list, always — and that is the honest state.
 *
 * The audience is undefined (reason 3 above), so there is no recipient to name.
 * Returning [] rather than omitting the function keeps the gap visible in code
 * and in the tests, instead of leaving a reader to wonder whether sellers are
 * notified and simply failing to find out.
 */
export const intentsForNewPost = (
  _post: Pick<WantedPostRow, "id" | "department_id" | "title">
): WantedNotificationIntent[] => []

/**
 * A one-line description of an intent, for a debug log.
 *
 * This is what the routes use. It proves the seam is wired to real data rather
 * than aspirational, while sending nothing: a log line reaches no seller and no
 * buyer, and it is the same diagnostic-not-copy discipline
 * `/store/ubid/prices` applies to `unsubstantiated_reason`.
 */
export const describeIntent = (intent: WantedNotificationIntent): string =>
  `[ubid-wanted] F-18 seam (NOT SENT): ${intent.kind} → ` +
  `${intent.recipient.type}:${intent.recipient.id} post=${intent.post_id}` +
  `${intent.response_id ? ` response=${intent.response_id}` : ""}`
