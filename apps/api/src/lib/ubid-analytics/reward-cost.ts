import type { IntegerRatio, SqlRunner } from "./types"

/**
 * Cost per reward: credits granted divided by orders earned.
 *
 * ⛔ INTEGER CENTAVOS END TO END. The numerator comes out of the ledger, which
 * is signed integer minor units and has to balance against real money; dividing
 * it into a float would produce a figure nobody can reconcile against the rows
 * that produced it. So a cost is a QUOTIENT AND A REMAINDER — 7 centavos over 2
 * orders is "3 remainder 1", never 3.5 — and `1750 / 8` stays exact instead of
 * becoming 218.75 and then 219 in whatever rounds it next.
 *
 * ⛔ A ZERO DENOMINATOR IS REPORTED, NOT DIVIDED. No Infinity, no NaN, no "0
 * cost because there were no orders". Granting ₱500 in a week with no orders is
 * a real and quite important fact, and `state: "ZERO_DENOMINATOR"` with the
 * numerator intact is how it stays visible.
 *
 * 🔑 "ORDERS EARNED" IS THE HARD PART, AND MOSTLY UNMEASURABLE.
 *
 *   * ORDERS PLACED in the window is a real count, but calling it "earned"
 *     claims the rewards caused them. It is reported as what it is.
 *   * ORDERS THAT ACTUALLY CONSUMED REWARD CREDIT is the only denominator with
 *     a real link between a grant and an order — a SPEND entry whose `ref_id`
 *     is an order. But NOTHING IN THIS CODEBASE CALLS `spend()`: no path lets a
 *     customer apply reward credit to an order, so that link has no writer and
 *     the stage is reported UNMEASURABLE rather than 0.
 *   * ORDERS CAUSED BY REWARDS is not measurable from any table here, now or
 *     after instrumentation. Causation needs a holdout group, which is what the
 *     A/B arms in `variants.ts` exist to provide; until an experiment has run,
 *     this says so instead of offering a number.
 *
 * Everything is reported PER CURRENCY. Adding centavos across currencies is
 * meaningless, and a single "total cost" figure would be exactly that.
 */

/** The ledger entry types that represent money going out to a customer. */
const GRANT_TYPES = "'SPIN_REWARD','CHECKIN_REWARD','MISSION_REWARD','REFERRAL_REWARD'"

const LIVE_ORDER = `o.deleted_at IS NULL
          AND o.canceled_at IS NULL
          AND o.is_draft_order = false
          AND o.status NOT IN ('draft','archived','canceled')`

export interface CurrencyCost {
  currency_code: string
  /** Credits granted by the reward mechanics, in minor units. */
  grants_minor: number
  grant_count: number
  /**
   * Positive ADJUSTMENT entries. An operator crediting an account by hand is
   * still money out, so it is counted — but kept separate, because it is not a
   * mechanic's cost and lumping it in would make a wheel look expensive.
   */
  positive_adjustments_minor: number
  /** grants + positive adjustments. The numerator of every ratio below. */
  cost_minor: number
  /** Real, live orders placed in the window in this currency. Null if the read failed. */
  orders_placed: number | null
  /**
   * Orders that actually consumed reward credit. Null when that link has no
   * writer — see `reward_spend_state`.
   */
  orders_with_reward_spend: number | null
  reward_spend_state: "MEASURED" | "UNMEASURABLE" | "READ_FAILED"
  reward_spend_reason?: string
  /** cost_minor per order placed. Not a causal claim. */
  cost_per_order_placed: IntegerRatio
  /** cost_minor per order that consumed credit. The attributable figure. */
  cost_per_rewarded_order: IntegerRatio
}

export interface RewardCostReport {
  window: { since: string; until: string }
  by_currency: CurrencyCost[]
  /**
   * Stated, not implied. Each entry is a thing an operator might expect to find
   * in this report and the reason it is not here.
   */
  unmeasurable: Array<{ what: string; reason: string }>
  /** True when a read failed; the numbers present are then incomplete. */
  partial: boolean
}

/**
 * An integer division that refuses to lie.
 *
 * Null inputs mean a read failed and propagate as READ_FAILED — never as a
 * zero that would quietly become a denominator or a cost of nothing.
 */
export const integerRatio = (
  numerator_minor: number | null,
  denominator: number | null
): IntegerRatio => {
  if (numerator_minor === null || denominator === null) {
    return {
      numerator_minor: numerator_minor ?? 0,
      denominator: denominator ?? 0,
      quotient_minor: null,
      remainder_minor: null,
      state: "READ_FAILED",
      reason: "a read failed; this is not a cost of zero",
    }
  }
  if (denominator === 0) {
    return {
      numerator_minor,
      denominator: 0,
      quotient_minor: null,
      remainder_minor: null,
      state: "ZERO_DENOMINATOR",
      reason: `${numerator_minor} minor units were granted against 0 orders; a cost per order does not exist, and the grant total is the number to look at`,
    }
  }
  // Integer division on non-negative inputs. Both stay exact.
  const quotient_minor = Math.trunc(numerator_minor / denominator)
  return {
    numerator_minor,
    denominator,
    quotient_minor,
    remainder_minor: numerator_minor - quotient_minor * denominator,
    state: "MEASURED",
  }
}

const num = (v: unknown): number => Number(v ?? 0)

export const rewardCostFor = async (
  knex: SqlRunner,
  args: { since: Date; until: Date }
): Promise<RewardCostReport> => {
  const binds = { since: args.since, until: args.until }
  let partial = false

  // ── Numerator: what the ledger actually paid out. ──────────────────────
  type Grants = { grants_minor: number; grant_count: number; adj: number }
  let grants = new Map<string, Grants>()
  try {
    const { rows } = await knex.raw(
      `SELECT currency_code,
              COALESCE(sum(amount_minor)
                FILTER (WHERE entry_type IN (${GRANT_TYPES})), 0)::bigint AS grants_minor,
              count(*) FILTER (WHERE entry_type IN (${GRANT_TYPES}))::int AS grant_count,
              COALESCE(sum(amount_minor)
                FILTER (WHERE entry_type = 'ADJUSTMENT' AND amount_minor > 0), 0)::bigint AS adj
         FROM ubid_engagement_ledger_entry
        WHERE created_at >= :since AND created_at < :until
        GROUP BY currency_code`,
      binds
    )
    grants = new Map<string, Grants>(
      rows.map((r): [string, Grants] => [
        String(r.currency_code),
        {
          grants_minor: num(r.grants_minor),
          grant_count: num(r.grant_count),
          adj: num(r.adj),
        },
      ])
    )
  } catch {
    partial = true
  }

  // ── Denominator A: real orders placed. ────────────────────────────────
  let placed: Map<string, number> | null = null
  try {
    const { rows } = await knex.raw(
      `SELECT o.currency_code, count(*)::bigint AS orders
         FROM "order" o
        WHERE ${LIVE_ORDER}
          AND o.created_at >= :since AND o.created_at < :until
        GROUP BY o.currency_code`,
      binds
    )
    placed = new Map<string, number>(
      rows.map((r): [string, number] => [String(r.currency_code), num(r.orders)])
    )
  } catch {
    partial = true
  }

  // ── Denominator B: orders that consumed reward credit. ────────────────
  //
  // 🔑 Probe first. If no SPEND has ever been written against an order then
  // this link has no writer at all, and a 0 here would read as "rewards earn
  // nothing" when the truth is "rewards cannot yet be spent".
  let spendState: CurrencyCost["reward_spend_state"] = "MEASURED"
  let spendReason: string | undefined
  let rewarded: Map<string, number> | null = null
  try {
    const probe = await knex.raw(
      `SELECT EXISTS (
         SELECT 1 FROM ubid_engagement_ledger_entry
          WHERE entry_type = 'SPEND' AND ref_type = 'order' AND ref_id IS NOT NULL
       ) AS present`
    )
    if (probe.rows[0]?.present !== true) {
      spendState = "UNMEASURABLE"
      spendReason =
        "no reward credit has ever been spent against an order — nothing calls spend() — so orders attributable to a reward have no writer; this is not a count of zero"
    } else {
      const { rows } = await knex.raw(
        `SELECT le.currency_code, count(DISTINCT le.ref_id)::bigint AS orders
           FROM ubid_engagement_ledger_entry le
           JOIN "order" o ON o.id = le.ref_id
          WHERE le.entry_type = 'SPEND'
            AND le.ref_type = 'order'
            AND le.ref_id IS NOT NULL
            AND ${LIVE_ORDER}
            AND o.created_at >= :since AND o.created_at < :until
          GROUP BY le.currency_code`,
        binds
      )
      rewarded = new Map<string, number>(
        rows.map((r): [string, number] => [String(r.currency_code), num(r.orders)])
      )
    }
  } catch {
    spendState = "READ_FAILED"
    spendReason = "the reward-spend read failed; this is not a count of zero"
    partial = true
  }

  // Every currency that appears on either side. A currency with grants and no
  // orders must still be listed — that is the zero-denominator case, and
  // dropping the row would hide the money.
  const currencies = new Set<string>([
    ...grants.keys(),
    ...(placed ? placed.keys() : []),
    ...(rewarded ? rewarded.keys() : []),
  ])

  const by_currency: CurrencyCost[] = []
  for (const currency_code of Array.from(currencies).sort()) {
    const g = grants.get(currency_code) ?? {
      grants_minor: 0,
      grant_count: 0,
      adj: 0,
    }
    const cost_minor = g.grants_minor + g.adj
    const orders_placed = placed ? (placed.get(currency_code) ?? 0) : null
    const orders_with_reward_spend =
      spendState === "MEASURED" && rewarded
        ? (rewarded.get(currency_code) ?? 0)
        : null

    by_currency.push({
      currency_code,
      grants_minor: g.grants_minor,
      grant_count: g.grant_count,
      positive_adjustments_minor: g.adj,
      cost_minor,
      orders_placed,
      orders_with_reward_spend,
      reward_spend_state: spendState,
      ...(spendReason ? { reward_spend_reason: spendReason } : {}),
      cost_per_order_placed: integerRatio(cost_minor, orders_placed),
      cost_per_rewarded_order:
        spendState === "MEASURED"
          ? integerRatio(cost_minor, orders_with_reward_spend)
          : {
              numerator_minor: cost_minor,
              denominator: 0,
              quotient_minor: null,
              remainder_minor: null,
              state: "READ_FAILED",
              reason:
                spendReason ??
                "the attributable denominator is unavailable; no cost per rewarded order can be stated",
            },
    })
  }

  const unmeasurable: RewardCostReport["unmeasurable"] = [
    {
      what: "orders caused by rewards",
      reason:
        "causation needs a holdout. No table here records whether an order would have happened without the reward; run an A/B arm (see ubid-analytics/variants.ts) and compare arms instead of reading a ratio as a cause.",
    },
  ]
  if (spendState !== "MEASURED" && spendReason) {
    unmeasurable.push({
      what: "orders that consumed reward credit",
      reason: spendReason,
    })
  }

  return {
    window: { since: args.since.toISOString(), until: args.until.toISOString() },
    by_currency,
    unmeasurable,
    partial,
  }
}
