import { flagFor } from "../ubid-engagement/flags"
import type { ExperimentDef } from "./variants"
import { experimentFrom } from "./variants"
import {
  ALL_GROUP,
  FUNNEL_STAGES,
  UNASSIGNED_GROUP,
  UNATTRIBUTED_GROUP,
  measured,
  readFailed,
  unmeasurable,
} from "./types"
import type {
  FlagWindow,
  FunnelGroup,
  FunnelReport,
  FunnelStageKey,
  SqlRunner,
  StageCount,
} from "./types"

/**
 * The funnel: sessions → views → adds → checkouts → orders, over a window,
 * grouped by feature-flag state and by A/B arm.
 *
 * ⛔ EVERY NUMBER HERE IS A REAL COUNT OF REAL ROWS, and where a stage cannot
 * be counted it says UNMEASURABLE instead of 0. That distinction is the entire
 * point of this file. §6.3 of the roadmap says "nothing is measured"; the
 * failure mode it describes is not an empty dashboard, it is a dashboard full
 * of confident zeroes that an operator reads as "the feature does not work"
 * when the truth is "the feature is not wired to anything".
 *
 * 🔑 THE INSTRUMENTATION TEST. Three of these stages read
 * `ubid_engagement_event`, and NOTHING IN THIS CODEBASE CALLS `recordEvent`
 * yet — grep it: the table has no writer outside tests, and it currently holds
 * zero rows. So before counting a window, each event-backed stage asks whether
 * an event of that type has EVER been recorded:
 *
 *   * never recorded anywhere → UNMEASURABLE. The stage has no writer.
 *   * recorded somewhere, none in this window → MEASURED 0. A real zero.
 *   * the read threw → READ_FAILED, count null.
 *
 * Without that test, "0 product views last week" is produced by a site with no
 * view tracking and by a site nobody visited, identically. The same test guards
 * CHECKOUT_STARTED, which depends on payment collections that only exist once
 * payments are wired.
 *
 * 🔑 THE ORDER JOIN. Units come from `order_item`, joined to the order on
 * (order_id, version) — quantity does NOT live on `order_line_item`, and the
 * offer link column is `order_line_item_id`. The corrected form is copied from
 * `soldSince` in ubid-engagement/scarcity.ts, where the wrong version threw on
 * every call while its catch returned 0 and three features shipped dead.
 */

export interface FunnelArgs {
  since: Date
  until: Date
  /**
   * Group every stage by the arms of the experiment THIS FLAG declares, and
   * report what the flag was set to across the window.
   */
  flag_key?: string | null
  /**
   * Narrow ORDER_UNITS to one offer. Uses the offer link, so it is also the
   * path that exercises the corrected `order_line_item_id` join.
   */
  offer_id?: string | null
}

/* ─────────────────────────────────────────────────────────────────────────
 * Grouping
 * ───────────────────────────────────────────────────────────────────────── */

/**
 * Both non-variant buckets are REAL counts, not errors:
 *
 *   * UNATTRIBUTED — the row carries no customer id at all. An anonymous
 *     visitor or a guest checkout. It genuinely cannot be in an arm, and
 *     folding it into one would stack every logged-out buyer on one side.
 *   * UNASSIGNED — a real customer who holds no assignment row. They were
 *     never shown the experiment, so they belong to neither arm.
 *
 * They are reported rather than dropped. A split funnel whose arms do not add
 * up to the total is the first thing that tells an operator the split is
 * partial, and dropping them hides exactly that.
 */
const groupExpr = (customerCol: string) =>
  `COALESCE(a.variant, CASE WHEN ${customerCol} IS NULL THEN '${UNATTRIBUTED_GROUP}' ELSE '${UNASSIGNED_GROUP}' END)`

const assignmentJoin = (customerCol: string) =>
  `LEFT JOIN ubid_analytics_assignment a
          ON a.customer_id = ${customerCol} AND a.experiment_key = :exp`

/**
 * `pg` already returns a Date for timestamptz. Stringifying it first drops the
 * milliseconds, which would make the "the flag changed at X" reason disagree
 * with the row it is quoting — the same correction `asDate` makes in
 * ubid-engagement/scarcity.ts.
 */
const asIso = (value: unknown): string | null => {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === "string" || typeof value === "number") {
    const d = new Date(value)
    return Number.isNaN(d.getTime()) ? null : d.toISOString()
  }
  return null
}

type GroupCounts = Map<string, number>

const toCounts = (rows: Array<Record<string, unknown>>): GroupCounts => {
  const out: GroupCounts = new Map()
  for (const row of rows) {
    out.set(String(row.grp), Number(row.c ?? 0))
  }
  return out
}

/* ─────────────────────────────────────────────────────────────────────────
 * Instrumentation probes
 * ───────────────────────────────────────────────────────────────────────── */

/** true / false / null, where null means the probe itself could not run. */
const probe = async (
  knex: SqlRunner,
  sql: string,
  binds: Record<string, unknown> = {}
): Promise<boolean | null> => {
  try {
    const { rows } = await knex.raw(sql, binds)
    return rows[0]?.present === true
  } catch {
    return null
  }
}

const eventTypeEverRecorded = (knex: SqlRunner, type: string) =>
  probe(
    knex,
    `SELECT EXISTS (SELECT 1 FROM ubid_engagement_event WHERE type = :t) AS present`,
    { t: type }
  )

const sessionsEverRecorded = (knex: SqlRunner) =>
  probe(
    knex,
    `SELECT EXISTS (
       SELECT 1 FROM ubid_engagement_event WHERE session_ref IS NOT NULL
     ) AS present`
  )

const checkoutEverObserved = (knex: SqlRunner) =>
  probe(
    knex,
    `SELECT EXISTS (
       SELECT 1 FROM cart_payment_collection WHERE deleted_at IS NULL
     ) AS present`
  )

const offerLinkEverRecorded = (knex: SqlRunner) =>
  probe(
    knex,
    `SELECT EXISTS (
       SELECT 1 FROM order_order_line_item_offer_offer WHERE deleted_at IS NULL
     ) AS present`
  )

const NOT_INSTRUMENTED = (what: string, writer: string) =>
  `${what} has never been recorded in this database, so this stage has no writer: ${writer}. Zero here would read as "it did not happen"; the truth is "it is not observed".`

/* ─────────────────────────────────────────────────────────────────────────
 * Stage reads. Each returns group → count, or throws.
 * ───────────────────────────────────────────────────────────────────────── */

const eventCounts = async (
  knex: SqlRunner,
  type: string,
  args: FunnelArgs,
  exp: ExperimentDef | null
): Promise<GroupCounts> => {
  if (!exp) {
    const { rows } = await knex.raw(
      `SELECT '${ALL_GROUP}' AS grp, count(*)::bigint AS c
         FROM ubid_engagement_event e
        WHERE e.type = :t AND e.occurred_at >= :since AND e.occurred_at < :until`,
      { t: type, since: args.since, until: args.until }
    )
    return toCounts(rows)
  }
  const { rows } = await knex.raw(
    `SELECT ${groupExpr("e.customer_id")} AS grp, count(*)::bigint AS c
       FROM ubid_engagement_event e
       ${assignmentJoin("e.customer_id")}
      WHERE e.type = :t AND e.occurred_at >= :since AND e.occurred_at < :until
      GROUP BY 1`,
    { t: type, since: args.since, until: args.until, exp: exp.key }
  )
  return toCounts(rows)
}

const sessionCount = async (
  knex: SqlRunner,
  args: FunnelArgs
): Promise<GroupCounts> => {
  const { rows } = await knex.raw(
    `SELECT '${ALL_GROUP}' AS grp, count(DISTINCT e.session_ref)::bigint AS c
       FROM ubid_engagement_event e
      WHERE e.session_ref IS NOT NULL
        AND e.occurred_at >= :since AND e.occurred_at < :until`,
    { since: args.since, until: args.until }
  )
  return toCounts(rows)
}

/** Real cart lines, from the cart's own record rather than from instrumentation. */
const cartLineCounts = async (
  knex: SqlRunner,
  args: FunnelArgs,
  exp: ExperimentDef | null
): Promise<GroupCounts> => {
  if (!exp) {
    const { rows } = await knex.raw(
      `SELECT '${ALL_GROUP}' AS grp, count(*)::bigint AS c
         FROM cart_line_item cli
         JOIN cart c ON c.id = cli.cart_id AND c.deleted_at IS NULL
        WHERE cli.deleted_at IS NULL
          AND cli.created_at >= :since AND cli.created_at < :until`,
      { since: args.since, until: args.until }
    )
    return toCounts(rows)
  }
  const { rows } = await knex.raw(
    `SELECT ${groupExpr("c.customer_id")} AS grp, count(*)::bigint AS c
       FROM cart_line_item cli
       JOIN cart c ON c.id = cli.cart_id AND c.deleted_at IS NULL
       ${assignmentJoin("c.customer_id")}
      WHERE cli.deleted_at IS NULL
        AND cli.created_at >= :since AND cli.created_at < :until
      GROUP BY 1`,
    { since: args.since, until: args.until, exp: exp.key }
  )
  return toCounts(rows)
}

/**
 * Carts that reached a payment collection, counted at the moment the payment
 * collection was created — which is when a buyer actually entered checkout.
 * `cart.completed_at` would count only the ones that FINISHED, which is the
 * order stage wearing a different name.
 */
const checkoutCounts = async (
  knex: SqlRunner,
  args: FunnelArgs,
  exp: ExperimentDef | null
): Promise<GroupCounts> => {
  if (!exp) {
    const { rows } = await knex.raw(
      `SELECT '${ALL_GROUP}' AS grp, count(DISTINCT c.id)::bigint AS c
         FROM cart c
         JOIN cart_payment_collection cpc
           ON cpc.cart_id = c.id AND cpc.deleted_at IS NULL
         JOIN payment_collection pc
           ON pc.id = cpc.payment_collection_id AND pc.deleted_at IS NULL
        WHERE c.deleted_at IS NULL
          AND pc.created_at >= :since AND pc.created_at < :until`,
      { since: args.since, until: args.until }
    )
    return toCounts(rows)
  }
  const { rows } = await knex.raw(
    `SELECT grp, count(DISTINCT cart_id)::bigint AS c FROM (
       SELECT c.id AS cart_id, ${groupExpr("c.customer_id")} AS grp
         FROM cart c
         JOIN cart_payment_collection cpc
           ON cpc.cart_id = c.id AND cpc.deleted_at IS NULL
         JOIN payment_collection pc
           ON pc.id = cpc.payment_collection_id AND pc.deleted_at IS NULL
         ${assignmentJoin("c.customer_id")}
        WHERE c.deleted_at IS NULL
          AND pc.created_at >= :since AND pc.created_at < :until
     ) s GROUP BY grp`,
    { since: args.since, until: args.until, exp: exp.key }
  )
  return toCounts(rows)
}

/**
 * Real orders. A draft, an archived order and a cancelled one are not a buyer
 * completing the funnel, so none of them are counted as one.
 */
const LIVE_ORDER = `o.deleted_at IS NULL
          AND o.canceled_at IS NULL
          AND o.is_draft_order = false
          AND o.status NOT IN ('draft','archived','canceled')`

const orderCounts = async (
  knex: SqlRunner,
  args: FunnelArgs,
  exp: ExperimentDef | null
): Promise<GroupCounts> => {
  if (!exp) {
    const { rows } = await knex.raw(
      `SELECT '${ALL_GROUP}' AS grp, count(*)::bigint AS c
         FROM "order" o
        WHERE ${LIVE_ORDER}
          AND o.created_at >= :since AND o.created_at < :until`,
      { since: args.since, until: args.until }
    )
    return toCounts(rows)
  }
  const { rows } = await knex.raw(
    `SELECT ${groupExpr("o.customer_id")} AS grp, count(*)::bigint AS c
       FROM "order" o
       ${assignmentJoin("o.customer_id")}
      WHERE ${LIVE_ORDER}
        AND o.created_at >= :since AND o.created_at < :until
      GROUP BY 1`,
    { since: args.since, until: args.until, exp: exp.key }
  )
  return toCounts(rows)
}

/**
 * Units ordered.
 *
 * 🔑 THE JOIN THAT KILLED THREE FEATURES. `quantity` and `order_id` are on
 * `order_item`; `order_line_item` carries neither. The order is matched on
 * (id, version) because `order_item` is versioned, and the offer link — when an
 * offer filter is asked for — joins `link.order_line_item_id = oi.item_id`, NOT
 * `line_item_id` and NOT against `order_line_item`.
 */
const orderUnitCounts = async (
  knex: SqlRunner,
  args: FunnelArgs,
  exp: ExperimentDef | null
): Promise<GroupCounts> => {
  const offerJoin = args.offer_id
    ? `JOIN order_order_line_item_offer_offer link
           ON link.order_line_item_id = oi.item_id
          AND link.deleted_at IS NULL
          AND link.offer_id = :offer`
    : ""
  const binds: Record<string, unknown> = {
    since: args.since,
    until: args.until,
  }
  if (args.offer_id) binds.offer = args.offer_id

  if (!exp) {
    const { rows } = await knex.raw(
      `SELECT '${ALL_GROUP}' AS grp, COALESCE(sum(oi.quantity), 0)::bigint AS c
         FROM "order" o
         JOIN order_item oi
           ON oi.order_id = o.id AND oi.version = o.version AND oi.deleted_at IS NULL
         ${offerJoin}
        WHERE ${LIVE_ORDER}
          AND o.created_at >= :since AND o.created_at < :until`,
      binds
    )
    return toCounts(rows)
  }
  const { rows } = await knex.raw(
    `SELECT ${groupExpr("o.customer_id")} AS grp,
            COALESCE(sum(oi.quantity), 0)::bigint AS c
       FROM "order" o
       JOIN order_item oi
         ON oi.order_id = o.id AND oi.version = o.version AND oi.deleted_at IS NULL
       ${offerJoin}
       ${assignmentJoin("o.customer_id")}
      WHERE ${LIVE_ORDER}
        AND o.created_at >= :since AND o.created_at < :until
      GROUP BY 1`,
    { ...binds, exp: exp.key }
  )
  return toCounts(rows)
}

/* ─────────────────────────────────────────────────────────────────────────
 * Flag state across a window
 * ───────────────────────────────────────────────────────────────────────── */

/**
 * What a flag was set to for the WHOLE window — or why that is unknowable.
 *
 * `ubid_engagement_flag` holds only the present value, so this reads the
 * append-only history in `ubid_analytics_flag_state`. Three honest answers:
 *
 *   * the window starts before history does → UNMEASURABLE. Back-filling it
 *     with today's value is a guess, and a guess rendered as a measurement is
 *     how a funnel ends up attributed to a flag that was off at the time.
 *   * the flag CHANGED inside the window → UNMEASURABLE, naming the moment.
 *     The counts straddle two states and splitting them is the operator's call
 *     (ask for two windows), not a number this function may invent.
 *   * one state held throughout → MEASURED, with the value and config.
 */
export const flagAcrossWindow = async (
  knex: SqlRunner,
  key: string,
  since: Date,
  until: Date
): Promise<FlagWindow> => {
  try {
    const held = await knex.raw(
      `SELECT enabled, config, observed_at
         FROM ubid_analytics_flag_state
        WHERE key = :k AND observed_at <= :since
        ORDER BY observed_at DESC, id DESC
        LIMIT 1`,
      { k: key, since }
    )
    const row = held.rows[0]
    if (!row) {
      const first = await knex.raw(
        `SELECT min(observed_at) AS started FROM ubid_analytics_flag_state WHERE key = :k`,
        { k: key }
      )
      const started = first.rows[0]?.started
      return {
        key,
        state: "UNMEASURABLE",
        enabled: null,
        config: null,
        reason: asIso(started)
          ? `flag history for "${key}" begins at ${asIso(started)}, after the window started; what it was set to before that was never recorded`
          : `no state has ever been recorded for flag "${key}", so what it was set to during the window is unknown`,
      }
    }

    const changed = await knex.raw(
      `SELECT min(observed_at) AS changed_at
         FROM ubid_analytics_flag_state
        WHERE key = :k AND observed_at > :since AND observed_at < :until`,
      { k: key, since, until }
    )
    const changed_at = changed.rows[0]?.changed_at
    if (changed_at) {
      return {
        key,
        state: "UNMEASURABLE",
        enabled: null,
        config: null,
        reason: `flag "${key}" changed at ${asIso(changed_at)}, inside the window; the counts span two different states`,
      }
    }

    return {
      key,
      state: "MEASURED",
      enabled: row.enabled === true,
      config: (row.config ?? {}) as Record<string, unknown>,
    }
  } catch {
    return {
      key,
      state: "READ_FAILED",
      enabled: null,
      config: null,
      reason: "the flag history read failed; this is not proof the flag was off",
    }
  }
}

/* ─────────────────────────────────────────────────────────────────────────
 * The report
 * ───────────────────────────────────────────────────────────────────────── */

const SOURCES: Record<FunnelStageKey, string> = {
  SESSION: "ubid_engagement_event.session_ref",
  PRODUCT_VIEW: "ubid_engagement_event (PRODUCT_VIEW)",
  ADD_TO_CART: "ubid_engagement_event (ADD_TO_CART)",
  CART_LINE_ADDED: "cart_line_item + cart",
  CHECKOUT_STARTED: "cart + cart_payment_collection + payment_collection",
  ORDER_PLACED: 'order',
  ORDER_UNITS: 'order + order_item (+ order_order_line_item_offer_offer)',
}

/** Resolve one stage into a per-group map plus the state it resolved in. */
interface StageResolution {
  /** Null when the stage could not be counted at all. */
  counts: GroupCounts | null
  state: "MEASURED" | "UNMEASURABLE" | "READ_FAILED"
  reason?: string
}

const resolveStage = async (
  instrumented: boolean | null,
  notInstrumentedReason: string,
  read: () => Promise<GroupCounts>
): Promise<StageResolution> => {
  if (instrumented === null) {
    return { counts: null, state: "READ_FAILED" }
  }
  if (instrumented === false) {
    return { counts: null, state: "UNMEASURABLE", reason: notInstrumentedReason }
  }
  try {
    return { counts: await read(), state: "MEASURED" }
  } catch {
    return { counts: null, state: "READ_FAILED" }
  }
}

const stageFor = (
  stage: FunnelStageKey,
  resolution: StageResolution,
  group: string
): StageCount => {
  if (resolution.state === "READ_FAILED") return readFailed(stage, SOURCES[stage])
  if (resolution.state === "UNMEASURABLE") {
    return unmeasurable(stage, resolution.reason ?? "unmeasurable", SOURCES[stage])
  }
  // A group with no row simply had no matching rows: a real zero.
  return measured(stage, resolution.counts?.get(group) ?? 0, SOURCES[stage])
}

export const funnelFor = async (
  knex: SqlRunner,
  args: FunnelArgs
): Promise<FunnelReport> => {
  const flag_key = args.flag_key?.trim() || null

  let experiment: ExperimentDef | null = null
  let flag: FlagWindow | null = null
  if (flag_key) {
    flag = await flagAcrossWindow(knex, flag_key, args.since, args.until)
    try {
      experiment = experimentFrom(await flagFor(knex, flag_key))
    } catch {
      experiment = null
    }
  }

  const [viewsEver, addsEver, sessionsEver, checkoutEver, offerLinkEver] =
    await Promise.all([
      eventTypeEverRecorded(knex, "PRODUCT_VIEW"),
      eventTypeEverRecorded(knex, "ADD_TO_CART"),
      sessionsEverRecorded(knex),
      checkoutEverObserved(knex),
      args.offer_id ? offerLinkEverRecorded(knex) : Promise.resolve(true),
    ])

  /** Resolve every stage once, ungrouped and grouped, then shape the report. */
  const resolveAll = async (exp: ExperimentDef | null) => {
    const resolutions = {} as Record<FunnelStageKey, StageResolution>

    resolutions.SESSION = exp
      ? {
          counts: null,
          state: "UNMEASURABLE",
          // 🔑 A real gap, stated rather than papered over. There is no column
          // anywhere joining `ubid_engagement_event.session_ref` to a customer,
          // a cart or an order, and a session that begins logged-out and later
          // signs in belongs to both an anonymous and a named actor. Splitting
          // it between arms would be a judgement call presented as a count.
          reason:
            "a session_ref is not linked to a customer id anywhere in the schema, so a session cannot be attributed to a variant; see the ungrouped total",
        }
      : await resolveStage(
          sessionsEver,
          NOT_INSTRUMENTED(
            "a session_ref",
            "nothing calls recordEvent, so no session is ever opened"
          ),
          () => sessionCount(knex, args)
        )

    resolutions.PRODUCT_VIEW = await resolveStage(
      viewsEver,
      NOT_INSTRUMENTED(
        "a PRODUCT_VIEW event",
        "no route or subscriber calls recordEvent with PRODUCT_VIEW"
      ),
      () => eventCounts(knex, "PRODUCT_VIEW", args, exp)
    )

    resolutions.ADD_TO_CART = await resolveStage(
      addsEver,
      NOT_INSTRUMENTED(
        "an ADD_TO_CART event",
        "no route or subscriber calls recordEvent with ADD_TO_CART"
      ),
      () => eventCounts(knex, "ADD_TO_CART", args, exp)
    )

    // Real carts always have a writer: Medusa itself. Zero here is a true zero.
    resolutions.CART_LINE_ADDED = await resolveStage(
      true,
      "",
      () => cartLineCounts(knex, args, exp)
    )

    resolutions.CHECKOUT_STARTED = await resolveStage(
      checkoutEver,
      NOT_INSTRUMENTED(
        "a cart payment collection",
        "no cart has ever reached payment, so entering checkout is not observable"
      ),
      () => checkoutCounts(knex, args, exp)
    )

    resolutions.ORDER_PLACED = await resolveStage(true, "", () =>
      orderCounts(knex, args, exp)
    )

    resolutions.ORDER_UNITS = await resolveStage(
      offerLinkEver,
      NOT_INSTRUMENTED(
        "an order-to-offer link",
        "no order line has ever been linked to an offer, so units cannot be attributed to this offer"
      ),
      () => orderUnitCounts(knex, args, exp)
    )

    return resolutions
  }

  const totals = await resolveAll(null)
  const total: StageCount[] = FUNNEL_STAGES.map((s) =>
    stageFor(s, totals[s], ALL_GROUP)
  )

  const groups: FunnelGroup[] = []
  if (experiment) {
    const grouped = await resolveAll(experiment)
    const names = [
      ...experiment.variants.map((v) => v.name),
      UNASSIGNED_GROUP,
      UNATTRIBUTED_GROUP,
    ]
    for (const group of names) {
      groups.push({
        group,
        stages: FUNNEL_STAGES.map((s) => stageFor(s, grouped[s], group)),
      })
    }
  }

  return {
    window: { since: args.since.toISOString(), until: args.until.toISOString() },
    flag,
    experiment: experiment
      ? { key: experiment.key, variants: experiment.variants.map((v) => v.name) }
      : null,
    total,
    groups,
  }
}
