/**
 * Reading a group buy.
 *
 * ⛔ The one number this whole feature lives or dies by is the headcount, and
 * it is `count(*)` over real join rows, read at request time. There is no
 * stored counter to drift, no minimum to make a lonely team look busier, no
 * multiplier and no floor. A team with one member reports one.
 *
 * 🔑 Unknown is not zero. A failed count comes back as null and a surface must
 * then show nothing at all — "0 of 5 joined" on a team that actually has four
 * is as wrong as padding it.
 */

import { flagFor } from "../ubid-engagement/flags"

import { tierAtHeadcount, tierDiscountClaim } from "./tiers"
import type {
  Membership,
  PublicTeamState,
  SqlRunner,
  Team,
  TeamState,
  TeamView,
  Tier,
  TierView,
} from "./types"

export const GROUP_BUY_FLAG = "group_buy"

const asDate = (v: unknown): Date =>
  v instanceof Date ? v : new Date(String(v))

const asInt = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number(v)

const rowToTeam = (r: Record<string, unknown>): Team => ({
  id: String(r.id),
  offer_id: String(r.offer_id),
  price_id: String(r.price_id),
  currency_code: String(r.currency_code),
  target_count: Number(r.target_count),
  starts_at: asDate(r.starts_at),
  ends_at: asDate(r.ends_at),
  state: String(r.state) as TeamState,
  closed_at: r.closed_at ? asDate(r.closed_at) : null,
  final_headcount: asInt(r.final_headcount),
  final_tier_id: r.final_tier_id ? String(r.final_tier_id) : null,
  final_unit_price_minor: asInt(r.final_unit_price_minor),
})

export const teamFor = async (knex: SqlRunner, team_id: string): Promise<Team | null> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_groupbuy_team WHERE id = :id`,
    { id: team_id }
  )
  return rows[0] ? rowToTeam(rows[0]) : null
}

export const tiersFor = async (knex: SqlRunner, team_id: string): Promise<Tier[]> => {
  const { rows } = await knex.raw(
    `SELECT id, team_id, min_headcount, unit_price_minor
       FROM ubid_groupbuy_tier WHERE team_id = :id ORDER BY min_headcount ASC`,
    { id: team_id }
  )
  return rows.map((r) => ({
    id: String(r.id),
    team_id: String(r.team_id),
    min_headcount: Number(r.min_headcount),
    unit_price_minor: Number(r.unit_price_minor),
  }))
}

/**
 * ⛔ The headcount. A count of join rows and nothing else.
 *
 * Null on a failed read, never 0 — see the module note.
 */
export const headcountFor = async (
  knex: SqlRunner,
  team_id: string
): Promise<number | null> => {
  try {
    const { rows } = await knex.raw(
      `SELECT count(*)::int AS headcount FROM ubid_groupbuy_join WHERE team_id = :id`,
      { id: team_id }
    )
    const n = rows[0]?.headcount
    return n === null || n === undefined ? null : Number(n)
  } catch {
    return null
  }
}

export const membershipFor = async (
  knex: SqlRunner,
  team_id: string,
  customer_id: string
): Promise<Membership | null> => {
  const { rows } = await knex.raw(
    `SELECT id, team_id, customer_id, quoted_minor, collected_minor, payment_state, joined_at
       FROM ubid_groupbuy_join WHERE team_id = :t AND customer_id = :c`,
    { t: team_id, c: customer_id }
  )
  const r = rows[0]
  if (!r) return null
  return {
    id: String(r.id),
    team_id: String(r.team_id),
    customer_id: String(r.customer_id),
    quoted_minor: Number(r.quoted_minor),
    collected_minor: Number(r.collected_minor),
    payment_state: String(r.payment_state) as Membership["payment_state"],
    joined_at: asDate(r.joined_at),
  }
}

/**
 * The state a buyer is shown.
 *
 * 🔑 A stored FORMING whose `ends_at` has passed is PENDING_CLOSE, not FORMING.
 * The window really is over; the outcome simply has not been recorded yet,
 * because closing runs on a schedule rather than at the instant of expiry.
 * Reporting FORMING there would leave a countdown rendering a negative number,
 * and "just restart it" is how fake urgency gets written.
 */
export const publicStateOf = (team: Team, now: Date = new Date()): PublicTeamState =>
  team.state === "FORMING" && now.getTime() >= team.ends_at.getTime()
    ? "PENDING_CLOSE"
    : team.state

/** Teams still taking members for an offer, soonest deadline first. */
export const openTeamsForOffer = async (
  knex: SqlRunner,
  offer_id: string,
  limit = 12,
  now: Date = new Date()
): Promise<Team[]> => {
  try {
    const { rows } = await knex.raw(
      `SELECT * FROM ubid_groupbuy_team
        WHERE offer_id = :o AND state = 'FORMING'
          AND ends_at > :now AND starts_at <= :now
        ORDER BY ends_at ASC LIMIT :limit`,
      { o: offer_id, now, limit }
    )
    return rows.map(rowToTeam)
  } catch {
    return []
  }
}

/**
 * One team, as a buyer sees it.
 *
 * Every tier price is run past the substantiated-discount guard individually,
 * because each one is its own claim: the deepest tier may be backed by history
 * while a shallower one is not, and in that case only the backed one carries a
 * percentage.
 */
export const teamView = async (
  knex: SqlRunner,
  team_id: string,
  opts: { customer_id?: string | null; now?: Date } = {}
): Promise<TeamView | null> => {
  const now = opts.now ?? new Date()
  const team = await teamFor(knex, team_id)
  if (!team) return null

  const [tiers, headcount] = await Promise.all([
    tiersFor(knex, team_id),
    headcountFor(knex, team_id),
  ])

  const membership = opts.customer_id
    ? await membershipFor(knex, team_id, opts.customer_id)
    : null

  // The tier that applies right now, from the real count. Unknown headcount
  // means no current price is asserted either.
  const current = headcount === null ? null : tierAtHeadcount(tiers, headcount)

  const tierViews: TierView[] = []
  for (const t of tiers) {
    const claim = await tierDiscountClaim(knex, team.price_id, t.unit_price_minor, now)
    tierViews.push({
      min_headcount: t.min_headcount,
      unit_price_minor: t.unit_price_minor,
      reached: headcount !== null && headcount >= t.min_headcount,
      discount_pct: claim.discount_pct,
      was_minor: claim.was_minor,
    })
  }

  return {
    team_id: team.id,
    offer_id: team.offer_id,
    currency_code: team.currency_code,
    state: publicStateOf(team, now),
    stored_state: team.state,
    ends_at: team.ends_at.toISOString(),
    server_now: now.toISOString(),
    target_count: team.target_count,
    headcount,
    needed: headcount === null ? null : Math.max(team.target_count - headcount, 0),
    current_unit_price_minor: current ? current.unit_price_minor : null,
    final_unit_price_minor: team.final_unit_price_minor,
    final_headcount: team.final_headcount,
    tiers: tierViews,
    joined: membership !== null,
    quoted_minor: membership ? membership.quoted_minor : null,
  }
}

/** Is the feature switched on? Off fails closed, like every engagement flag. */
export const groupBuyEnabled = async (knex: SqlRunner): Promise<boolean> =>
  (await flagFor(knex, GROUP_BUY_FLAG)).enabled
