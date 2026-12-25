/**
 * PRODUCT_VIEW: the policy for an event uBid cannot observe for itself.
 *
 * ⛔ SAY IT PLAINLY: A CLIENT-REPORTED VIEW CAN BE FARMED. A view happens in a
 * browser. There is no server-side row that proves someone looked at a product
 * page, which is why this is the only event type in the engine that is taken on
 * a caller's word. Anyone holding a storefront session can POST views for
 * products they never opened, and no validation in this file changes that. The
 * limits below reduce the volume and the blast radius; they do not make the
 * signal trustworthy, and nothing that pays money may treat it as if they did.
 *
 * What that means in practice, enforced here and stated for the reader:
 *
 *   1. ONE TYPE, NOT AN EVENT BUS. The body's `type` must be the literal
 *      "PRODUCT_VIEW". It is never forwarded to `recordEvent`; the constant is.
 *      A caller cannot write CHECKIN, SPIN, MISSION_PROGRESS, WISHLIST_ADD or
 *      ADD_TO_CART through this route, because those are either server-observed
 *      or reward-bearing.
 *   2. NO CALLER-SUPPLIED IDENTITY. `customer_id` is taken from the
 *      authenticated context and from nowhere else. A `customer_id` in the body
 *      is ignored, not honoured and not rejected-with-a-hint — otherwise one
 *      account could stuff another account's mission progress.
 *   3. A REAL REF OR NOTHING. The ref must name a product row that exists and
 *      is published. Without that check a caller can mint rows for ids that
 *      were never in the catalogue and sit permanently in the trending
 *      ranker's candidate set.
 *   4. CAPPED PER ACTOR PER HOUR, and de-duplicated per (actor, product) over a
 *      repeat window — so holding F5 on one product page reports one view, not
 *      four hundred.
 *   5. REFUSED WHEN UNATTRIBUTABLE. Neither a customer nor a session reference
 *      means the event could never be capped or de-duplicated afterwards, which
 *      is what the table's own CHECK says too.
 *   6. NEVER A REWARD ON ITS OWN. Nothing in this file grants, reserves or
 *      touches `ubid_engagement_ledger_entry` or the fraud quotas. A view
 *      becomes credit only if a mission counts it, and a mission counts
 *      DISTINCT products, caps per period and per day, and is claimed through
 *      its own endpoint.
 *
 * 🔑 THE CAP IS ADVISORY, NOT A DATABASE CONSTRAINT. It is a count-then-insert,
 * so two simultaneous requests can both pass it. That is the deliberate
 * opposite of the reward path, where `ubid_engagement_reserve_quotas` makes the
 * cap a CHECK constraint precisely because money depends on it. Nothing is paid
 * on a view, so a cap that leaks a few events under concurrency costs a shelf a
 * little noise, and a row lock on every page view costs every buyer latency.
 */

import {
  configInt,
  flagFor,
  type FlagState,
} from "../../../../lib/ubid-engagement/flags"
import { countEvents, recordEvent } from "../../../../lib/ubid-engagement/events"
import type { SqlRunner } from "../../../../lib/ubid-engagement/types"
import { RECORDING_FLAG } from "../../../../workflows/hooks/engagement-recording"

/** The ONLY event type this endpoint will write. Not read from the body. */
export const VIEW_EVENT_TYPE = "PRODUCT_VIEW" as const

/** The ONLY ref grain this endpoint accepts. */
export const VIEW_REF_TYPE = "product" as const

/**
 * A session reference must look like one `newEventSession()` minted:
 * `ubsess_` + 24 lowercase hex. A caller can still generate its own and rotate
 * it — see the farming note above — but the shape keeps the column free of
 * arbitrary caller text that no cap could ever group by.
 */
export const SESSION_REF_PATTERN = /^ubsess_[0-9a-f]{24}$/

export const MAX_REF_ID_LENGTH = 120

/** Views one actor may report per hour before being refused. */
export const DEFAULT_VIEWS_PER_HOUR = 120

/** Repeat views of the SAME product by the same actor inside this are dropped. */
export const DEFAULT_REPEAT_MINUTES = 30

export type ViewRefusal =
  | "FEATURE_OFF"
  | "UNSUPPORTED_TYPE"
  | "UNSUPPORTED_REF_TYPE"
  | "BAD_REF"
  | "UNATTRIBUTABLE"
  | "UNKNOWN_PRODUCT"
  | "RATE_LIMITED"
  | "NOT_RECORDED"

export interface ViewLimits {
  views_per_hour: number
  repeat_minutes: number
}

/**
 * Limits, from the recording flag's own config, with defaults.
 *
 * `flagFor` answers `{ enabled: false, config: {} }` for a key with no row, so
 * an unconfigured deployment gets the defaults above rather than a zero cap
 * that would refuse every view.
 */
export const viewLimits = async (knex: SqlRunner): Promise<ViewLimits> => {
  let flag: FlagState = { key: RECORDING_FLAG, enabled: false, config: {} }
  try {
    flag = await flagFor(knex, RECORDING_FLAG)
  } catch {
    /* defaults */
  }
  return {
    views_per_hour: Math.max(
      1,
      configInt(flag, "view_per_actor_per_hour", DEFAULT_VIEWS_PER_HOUR)
    ),
    repeat_minutes: configInt(
      flag,
      "view_repeat_minutes",
      DEFAULT_REPEAT_MINUTES
    ),
  }
}

export interface ParsedView {
  ref_type: typeof VIEW_REF_TYPE
  ref_id: string
  customer_id: string | null
  session_ref: string | null
}

export type ParseResult =
  | { ok: true; view: ParsedView }
  | { ok: false; refusal: ViewRefusal }

/**
 * Read the request. Nothing in here touches the database, so a malformed or
 * hostile body is refused before it can cost a query.
 *
 * `customer_id` is a PARAMETER, resolved by the route from the authenticated
 * context. The body is never consulted for it — there is deliberately no code
 * path by which `body.customer_id` is read.
 */
export const parseViewRequest = (
  body: unknown,
  ctx: { customer_id: string | null }
): ParseResult => {
  const b = (body ?? {}) as Record<string, unknown>

  if (b.type !== VIEW_EVENT_TYPE) {
    return { ok: false, refusal: "UNSUPPORTED_TYPE" }
  }
  if (b.ref_type !== undefined && b.ref_type !== VIEW_REF_TYPE) {
    return { ok: false, refusal: "UNSUPPORTED_REF_TYPE" }
  }

  const ref_id = typeof b.ref_id === "string" ? b.ref_id.trim() : ""
  if (!ref_id || ref_id.length > MAX_REF_ID_LENGTH) {
    return { ok: false, refusal: "BAD_REF" }
  }

  const customer_id = ctx.customer_id?.trim() || null
  const raw_session = typeof b.session_ref === "string" ? b.session_ref : ""
  // 🔑 The session reference is the ANONYMOUS fallback, not an extra column to
  // fill in. An authenticated caller's event attributes to the account and
  // drops whatever reference the body carried — otherwise one signed-in caller
  // could staple its own customer id onto somebody else's session reference and
  // corrupt the only place in this schema where the two could ever be joined.
  const session_ref =
    !customer_id && SESSION_REF_PATTERN.test(raw_session) ? raw_session : null

  if (!customer_id && !session_ref) {
    return { ok: false, refusal: "UNATTRIBUTABLE" }
  }

  return {
    ok: true,
    view: { ref_type: VIEW_REF_TYPE, ref_id, customer_id, session_ref },
  }
}

/** `true`/`false`, or `null` when the read itself failed. Never throws. */
const exists = async (
  knex: SqlRunner,
  sql: string,
  binds: Record<string, unknown>
): Promise<boolean | null> => {
  try {
    const { rows } = await knex.raw(sql, binds)
    return rows.length > 0
  } catch {
    return null
  }
}

/** The ref must name a product that is really in the published catalogue. */
export const publishedProductExists = (knex: SqlRunner, product_id: string) =>
  exists(
    knex,
    `SELECT 1 FROM product
      WHERE id = :id AND deleted_at IS NULL AND status = 'published'
      LIMIT 1`,
    { id: product_id }
  )

/** Has this actor already reported this product inside the repeat window? */
export const reportedRecently = (
  knex: SqlRunner,
  view: ParsedView,
  minutes: number
) =>
  exists(
    knex,
    `SELECT 1 FROM ubid_engagement_event
      WHERE type = 'PRODUCT_VIEW'
        AND ref_type = :rt
        AND ref_id = :ri
        AND occurred_at >= now() - (:mins * interval '1 minute')
        AND ((:c)::text IS NOT NULL AND customer_id = :c
          OR (:s)::text IS NOT NULL AND session_ref = :s)
      LIMIT 1`,
    {
      rt: view.ref_type,
      ri: view.ref_id,
      mins: minutes,
      c: view.customer_id,
      s: view.session_ref,
    }
  )

export interface ViewOutcome {
  recorded: boolean
  refusal: ViewRefusal | null
  /** Views already reported by this actor in the last hour, when known. */
  reported_last_hour: number | null
}

const refuse = (
  refusal: ViewRefusal,
  reported_last_hour: number | null = null
): ViewOutcome => ({ recorded: false, refusal, reported_last_hour })

/**
 * Apply the limits and, if they all pass, record one view.
 *
 * Never throws. Every refusal is a named outcome, so the route maps it to a
 * status code instead of guessing from an exception.
 */
export const recordProductView = async (
  knex: SqlRunner,
  view: ParsedView,
  limits: ViewLimits
): Promise<ViewOutcome> => {
  // 1. The per-actor hourly cap, FIRST — before any catalogue fan-out, so a
  //    caller cannot use this endpoint as an unmetered product-id oracle.
  let reported_last_hour: number | null = null
  try {
    reported_last_hour = await countEvents(knex, {
      type: VIEW_EVENT_TYPE,
      customer_id: view.customer_id,
      session_ref: view.session_ref,
      since: new Date(Date.now() - 3600_000),
    })
  } catch {
    // Fail CLOSED: a cap that cannot be checked is not a cap.
    return refuse("RATE_LIMITED")
  }
  if (reported_last_hour >= limits.views_per_hour) {
    return refuse("RATE_LIMITED", reported_last_hour)
  }

  // 2. One view per actor per product per window. Reloading is not viewing
  //    again, and this is also what stops an F5 loop filling a shelf.
  if (limits.repeat_minutes > 0) {
    const repeat = await reportedRecently(knex, view, limits.repeat_minutes)
    if (repeat === null) return refuse("NOT_RECORDED", reported_last_hour)
    if (repeat) {
      // Not an error: the view is real, it is simply already counted.
      return { recorded: false, refusal: null, reported_last_hour }
    }
  }

  // 3. A real, published product or nothing.
  const real = await publishedProductExists(knex, view.ref_id)
  if (real === null) return refuse("NOT_RECORDED", reported_last_hour)
  if (!real) return refuse("UNKNOWN_PRODUCT", reported_last_hour)

  const written = await recordEvent(knex, {
    // The constant, never `body.type`.
    type: VIEW_EVENT_TYPE,
    customer_id: view.customer_id,
    session_ref: view.session_ref,
    ref_type: view.ref_type,
    ref_id: view.ref_id,
    // `source` marks this row as taken on a caller's word, so any future
    // reader can weigh it differently from a server-observed ADD_TO_CART.
    metadata: { source: "client_report" },
  })

  return {
    recorded: written,
    refusal: written ? null : "NOT_RECORDED",
    reported_last_hour: reported_last_hour + (written ? 1 : 0),
  }
}
