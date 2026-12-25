/**
 * The engagement WRITER. `recordEvent` had no production caller; this is it.
 *
 * ⛔ THE ONE RULE: recording can never break browsing or break a cart. Every
 * export here swallows its own failures. `recordEvent` already returns false
 * rather than throwing; nothing added here may undo that, so every read this
 * file makes is wrapped too. A lost event is a gap in a shelf's ranking; a
 * thrown error on the add-to-cart path is a buyer who cannot buy.
 *
 * ── Why this module holds no hook registration ─────────────────────────────
 *
 * It is imported by two surfaces with nothing else in common: the add-to-cart
 * workflow hook (record-add-to-cart.ts) and the client view endpoint
 * (api/store/ubid/events). Both must agree on exactly one answer to "is
 * recording switched on?", and a second copy of that list is how two surfaces
 * come to disagree about whether a feature is live. Importing a module that
 * registers a hook from an HTTP route would run that registration as an import
 * side effect, so the registration lives in its own file and the logic lives
 * here. This file registers nothing and exports no workflow.
 */

import {
  recordEvent,
  type RecordEventInput,
} from "../../lib/ubid-engagement/events"
import type { SqlRunner } from "../../lib/ubid-engagement/types"

/**
 * The dedicated kill switch for recording.
 *
 * 🚨 READ THIS BEFORE BELIEVING EVENTS ARE BEING WRITTEN. `flagFor` fails
 * closed on an unknown key, and there is NO `engagement_events` row in
 * `ubid_engagement_flag` — no migration seeds one, and seeding it is outside
 * this change's file scope. Gating solely on a flag whose row does not exist
 * would reproduce the exact defect this change exists to fix: a writer that is
 * built, registered, reachable, and unreachable in practice.
 *
 * So the gate is: this switch, OR any surface that READS these events being
 * on. The fallback is not fail-open — every reader flag ships `false` too, so
 * a database nobody has configured still records nothing. What it buys is that
 * switching on the trending shelf also switches on the writer that fills it,
 * instead of producing a permanently empty shelf an operator cannot fix.
 *
 * Seeding `engagement_events` gives recording its own switch and makes the
 * fallback redundant; until then the readers are the switch.
 */
export const RECORDING_FLAG = "engagement_events"

/** Every surface that reads `ubid_engagement_event` to show a buyer something. */
export const READER_FLAGS = [
  "trending_shelf",
  "best_deals_shelf",
  "missions",
] as const

/** All keys whose being on means these events are wanted by something. */
export const RECORDING_FLAG_KEYS: string[] = [
  RECORDING_FLAG,
  ...READER_FLAGS,
]

/**
 * Is recording switched on? Fails CLOSED — a failed read records nothing.
 *
 * One primary-key lookup over the whole key set rather than one per key: this
 * sits on the add-to-cart path, and four round trips per cart write is a cost
 * with no answer attached.
 */
export const recordingEnabled = async (knex: SqlRunner): Promise<boolean> => {
  try {
    const { rows } = await knex.raw(
      `SELECT 1 AS on
         FROM ubid_engagement_flag
        WHERE enabled = true
          AND key = ANY(:keys)
        LIMIT 1`,
      { keys: RECORDING_FLAG_KEYS }
    )
    return rows.length > 0
  } catch {
    return false
  }
}

/* ─────────────────────────────────────────────────────────────────────────
 * ADD_TO_CART
 * ───────────────────────────────────────────────────────────────────────── */

/**
 * How far back a line item may have been created and still count as "just
 * added". The hook runs in the same request that created the row, so this is
 * ~0 seconds in practice; the window exists only so a retried workflow still
 * attributes the add rather than losing it.
 */
export const DEFAULT_ADD_WINDOW_SECONDS = 600

/**
 * How far back the de-duplication check looks. MUST exceed the window above,
 * or a line item could be recorded twice. It is bounded rather than unbounded
 * so the check rides `ubid_ee_type_time_idx (type, occurred_at DESC)` instead
 * of scanning every event ever recorded on the hot cart path.
 */
export const DEDUPE_WINDOW_SECONDS = 3600

/** Ceiling on how many line items one invocation will attribute. */
export const MAX_LINES_PER_PASS = 50

export interface PendingAdd {
  line_item_id: string
  customer_id: string | null
  cart_id: string
  offer_id: string | null
  variant_id: string | null
  product_id: string | null
  quantity: number | null
}

const str = (v: unknown): string | null => {
  if (typeof v !== "string") return null
  const t = v.trim()
  return t.length ? t : null
}

/**
 * Line items that genuinely exist on this cart, were created inside the
 * window, and have not already been attributed.
 *
 * 🔑 THE TRUTH IS THE ROW, NOT THE REQUEST. Nothing here reads the workflow's
 * input or trusts a count the caller passed. It reads `cart_line_item`, which
 * is written by Medusa itself for its own reasons and rolled back by Medusa's
 * own compensation. That is why this seam covers every path that adds to a
 * cart rather than the one route somebody remembered to instrument.
 *
 * The offer is taken through a LATERAL with a deterministic order: the link
 * table's primary key is (line_item_id, offer_id), so a plain LEFT JOIN could
 * multiply a line item into two rows and record the same add twice.
 */
export const pendingCartAdds = async (
  knex: SqlRunner,
  cart_id: string,
  opts: { window_seconds?: number; cap?: number } = {}
): Promise<PendingAdd[]> => {
  const window_seconds = opts.window_seconds ?? DEFAULT_ADD_WINDOW_SECONDS
  const cap = opts.cap ?? MAX_LINES_PER_PASS
  try {
    const { rows } = await knex.raw(
      `SELECT cli.id          AS line_item_id,
              c.customer_id   AS customer_id,
              c.id            AS cart_id,
              l.offer_id      AS offer_id,
              cli.variant_id  AS variant_id,
              cli.product_id  AS product_id,
              cli.quantity    AS quantity
         FROM cart_line_item cli
         JOIN cart c
           ON c.id = cli.cart_id
          AND c.deleted_at IS NULL
          AND c.completed_at IS NULL
         LEFT JOIN LATERAL (
              SELECT ll.offer_id
                FROM cart_line_item_offer_offer ll
               WHERE ll.line_item_id = cli.id
                 AND ll.deleted_at IS NULL
               ORDER BY ll.offer_id
               LIMIT 1
         ) l ON TRUE
        WHERE cli.cart_id = :cart
          AND cli.deleted_at IS NULL
          AND cli.created_at >= now() - (:window * interval '1 second')
          AND NOT EXISTS (
                SELECT 1
                  FROM ubid_engagement_event e
                 WHERE e.type = 'ADD_TO_CART'
                   AND e.occurred_at >= now() - (:dedupe * interval '1 second')
                   AND e.metadata ->> 'line_item_id' = cli.id)
        ORDER BY cli.created_at ASC, cli.id ASC
        LIMIT :cap`,
      {
        cart: cart_id,
        window: window_seconds,
        dedupe: DEDUPE_WINDOW_SECONDS,
        cap,
      }
    )
    return rows.map((r) => ({
      line_item_id: String(r.line_item_id),
      customer_id: str(r.customer_id),
      cart_id: String(r.cart_id),
      offer_id: str(r.offer_id),
      variant_id: str(r.variant_id),
      product_id: str(r.product_id),
      quantity:
        typeof r.quantity === "number" ? r.quantity : Number(r.quantity ?? NaN),
    }))
  } catch {
    // Unreadable is not "nothing was added" — it is "we cannot say", and the
    // only safe thing to do with that on a cart write is nothing.
    return []
  }
}

/**
 * The grain this add is attributable at.
 *
 * Offer first: in Mercur every cart line must resolve to an offer (see
 * packages/core cart hooks), and the offer is the thing a buyer can actually
 * buy, so it is the grain the trending ranker scores without fanning out. The
 * variant and product fallbacks exist for a line whose offer link has not been
 * written yet; a line with none of the three is UNATTRIBUTABLE and is skipped
 * rather than recorded against a guess.
 */
export const refFor = (
  add: PendingAdd
): { ref_type: "offer" | "variant" | "product"; ref_id: string } | null => {
  if (add.offer_id) return { ref_type: "offer", ref_id: add.offer_id }
  if (add.variant_id) return { ref_type: "variant", ref_id: add.variant_id }
  if (add.product_id) return { ref_type: "product", ref_id: add.product_id }
  return null
}

/**
 * The actor.
 *
 * A signed-in cart attributes to the customer. An anonymous cart attributes to
 * the CART ID as its session reference — uBid's own, server-minted handle for
 * one anonymous shopper, which the browser cannot forge into someone else's.
 * It is distinguishable from a storefront-minted reference by its `cart_`
 * prefix, against `ubsess_` from `newEventSession()`.
 *
 * An add with neither is refused, as the table's own CHECK demands.
 */
export const actorFor = (
  add: PendingAdd
): { customer_id: string | null; session_ref: string | null } | null => {
  if (add.customer_id) {
    return { customer_id: add.customer_id, session_ref: null }
  }
  if (add.cart_id) {
    return { customer_id: null, session_ref: add.cart_id }
  }
  return null
}

/**
 * Record every unattributed add on this cart. Returns the line item ids that
 * were actually written, for the workflow's compensation to undo.
 *
 * Never throws.
 */
export const recordCartAdds = async (
  knex: SqlRunner,
  cart_id: string,
  opts: { window_seconds?: number; cap?: number } = {}
): Promise<string[]> => {
  const recorded: string[] = []
  const pending = await pendingCartAdds(knex, cart_id, opts)
  for (const add of pending) {
    const ref = refFor(add)
    const actor = actorFor(add)
    if (!ref || !actor) continue
    const input: RecordEventInput = {
      type: "ADD_TO_CART",
      customer_id: actor.customer_id,
      session_ref: actor.session_ref,
      ref_type: ref.ref_type,
      ref_id: ref.ref_id,
      metadata: {
        // The de-duplication key. Also what the compensation deletes by.
        line_item_id: add.line_item_id,
        cart_id: add.cart_id,
        quantity: Number.isFinite(add.quantity) ? add.quantity : null,
        // Server-observed, so a reader can tell these apart from the
        // client-reported views that share this table.
        source: "cart_line_item",
      },
    }
    if (await recordEvent(knex, input)) {
      recorded.push(add.line_item_id)
    }
  }
  return recorded
}

/**
 * Undo exactly the events this pass wrote.
 *
 * This is not a backfill in reverse — it is the compensation for a workflow
 * that failed after the line items were created and then deleted them again.
 * Leaving the event behind would make a cart that never happened rank a shelf.
 * Bounded by the same window as the de-duplication check so it cannot reach an
 * older, legitimate event for a reused id.
 *
 * Never throws: a failed compensation must not mask the original failure.
 */
export const forgetCartAdds = async (
  knex: SqlRunner,
  line_item_ids: string[]
): Promise<void> => {
  if (!line_item_ids.length) return
  try {
    await knex.raw(
      `DELETE FROM ubid_engagement_event
        WHERE type = 'ADD_TO_CART'
          AND occurred_at >= now() - (:dedupe * interval '1 second')
          AND metadata ->> 'line_item_id' = ANY(:ids)`,
      { ids: line_item_ids, dedupe: DEDUPE_WINDOW_SECONDS }
    )
  } catch {
    /* nothing to do but leave it */
  }
}

/**
 * The cart id, read structurally out of whatever the hook was handed.
 *
 * Deliberately not typed against a core-flows DTO: `updateCartPromotionsWorkflow`
 * is reached from two different parents with slightly different shapes, and a
 * reader that destructures the wrong one silently yields undefined and records
 * nothing — a writer that is registered, runs, and writes nothing, which is the
 * failure mode this whole change exists to remove.
 */
export const cartIdFrom = (payload: unknown): string | null => {
  if (!payload || typeof payload !== "object") return null
  const p = payload as { cart?: unknown; input?: unknown }
  const fromCart =
    p.cart && typeof p.cart === "object"
      ? str((p.cart as { id?: unknown }).id)
      : null
  if (fromCart) return fromCart
  if (p.input && typeof p.input === "object") {
    const input = p.input as { cart_id?: unknown; cart?: unknown }
    const fromInput = str(input.cart_id)
    if (fromInput) return fromInput
    if (input.cart && typeof input.cart === "object") {
      return str((input.cart as { id?: unknown }).id)
    }
  }
  return null
}
