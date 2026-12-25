/**
 * Joining a team.
 *
 * 🔑 Idempotent per (customer, team), by a UNIQUE index rather than by a check
 * in this file. A double-tapped button, a retried POST and a duplicated mobile
 * request all add one member, and the headcount they feed counts one. An
 * application-level "have they joined already?" loses the race; the index does
 * not.
 *
 * ⛔ Nothing a caller sends decides anything. The body carries a team id and
 * the authenticated customer, and that is all it can carry:
 *   * the PRICE is set by a database trigger from the tier table and the real
 *     count, so a client cannot quote itself a cheaper seat;
 *   * whether the team is still open is decided by the stored `ends_at`
 *     against the DATABASE clock, so a client cannot join a finished deal by
 *     believing in a different "now";
 *   * there is no quantity, because one join is one seat — a headcount that
 *     could be moved by a basket size is not a headcount.
 *
 * The checks below are a courtesy to the storefront, so a refusal comes back as
 * a readable reason instead of a constraint violation. They are not the
 * enforcement. The triggers in the migration are.
 */

import crypto from "crypto"

import { GroupBuyRejected } from "./errors"
import { GROUP_BUY_FLAG, headcountFor, membershipFor, teamFor } from "./teams"
import { flagFor } from "../ubid-engagement/flags"
import type { JoinRefusal, JoinResult, SqlRunner } from "./types"

const newJoinId = () => `ubgbj_${crypto.randomBytes(12).toString("hex")}`

/**
 * Map the trigger's refusals back to a reason.
 *
 * A storefront that raced the window close gets WINDOW_ENDED from the database
 * rather than from the pre-check, and it must read the same either way.
 */
const refusalFromError = (e: unknown): JoinRefusal | null => {
  const err = e as { code?: string; message?: string }
  const message = String(err?.message ?? "")
  if (/cannot be joined|ended at/.test(message)) return "WINDOW_ENDED"
  if (/has not started/.test(message)) return "NOT_STARTED"
  if (/is not taking members/.test(message)) return "TEAM_CLOSED"
  if (/no tier price/.test(message)) return "NO_TIER_PRICE"
  if (/does not exist/.test(message)) return "UNKNOWN_TEAM"
  return null
}

const refused = (
  team_id: string,
  customer_id: string,
  refusal: JoinRefusal,
  headcount: number | null,
  needed: number | null
): JoinResult => ({
  team_id,
  customer_id,
  join_id: null,
  joined: false,
  already_member: false,
  headcount,
  needed,
  quoted_minor: null,
  refusal,
})

export const joinTeam = async (
  knex: SqlRunner,
  input: { team_id: string; customer_id: string }
): Promise<JoinResult> => {
  if (!input.team_id) throw new GroupBuyRejected("a join needs a team")
  if (!input.customer_id) throw new GroupBuyRejected("a join needs a customer")

  const { team_id, customer_id } = input

  const flag = await flagFor(knex, GROUP_BUY_FLAG)
  if (!flag.enabled) {
    return refused(team_id, customer_id, "FEATURE_OFF", null, null)
  }

  const team = await teamFor(knex, team_id)
  if (!team) return refused(team_id, customer_id, "UNKNOWN_TEAM", null, null)

  // An existing membership is reported before anything else is attempted, so a
  // member who retries after the window closed still gets their own seat back
  // rather than a refusal about a deal they are already in.
  const existing = await membershipFor(knex, team_id, customer_id)
  if (existing) {
    const headcount = await headcountFor(knex, team_id)
    return {
      team_id,
      customer_id,
      join_id: existing.id,
      joined: false,
      already_member: true,
      headcount,
      needed: headcount === null ? null : Math.max(team.target_count - headcount, 0),
      quoted_minor: existing.quoted_minor,
      refusal: null,
    }
  }

  const headcountBefore = await headcountFor(knex, team_id)
  const neededBefore =
    headcountBefore === null ? null : Math.max(team.target_count - headcountBefore, 0)

  if (team.state !== "FORMING") {
    return refused(team_id, customer_id, "TEAM_CLOSED", headcountBefore, neededBefore)
  }

  let rows: Array<Record<string, unknown>>
  try {
    // `quoted_minor` is supplied as a placeholder and OVERWRITTEN by the gate
    // trigger from the tier table. It is passed only because the column is NOT
    // NULL; nothing here is the price.
    const res = await knex.raw(
      `INSERT INTO ubid_groupbuy_join (id, team_id, customer_id, quoted_minor)
       VALUES (:id, :t, :c, 1)
       ON CONFLICT (team_id, customer_id) DO NOTHING
       RETURNING id, quoted_minor`,
      { id: newJoinId(), t: team_id, c: customer_id }
    )
    rows = res.rows
  } catch (e) {
    const refusal = refusalFromError(e)
    if (refusal) return refused(team_id, customer_id, refusal, headcountBefore, neededBefore)
    throw e
  }

  // Lost the race to a concurrent identical join: the other one is the member,
  // and this call reports it rather than claiming a second seat.
  if (rows.length === 0) {
    const member = await membershipFor(knex, team_id, customer_id)
    const headcount = await headcountFor(knex, team_id)
    return {
      team_id,
      customer_id,
      join_id: member ? member.id : null,
      joined: false,
      already_member: member !== null,
      headcount,
      needed: headcount === null ? null : Math.max(team.target_count - headcount, 0),
      quoted_minor: member ? member.quoted_minor : null,
      refusal: null,
    }
  }

  const headcount = await headcountFor(knex, team_id)
  return {
    team_id,
    customer_id,
    join_id: String(rows[0].id),
    joined: true,
    already_member: false,
    headcount,
    needed: headcount === null ? null : Math.max(team.target_count - headcount, 0),
    quoted_minor: Number(rows[0].quoted_minor),
    refusal: null,
  }
}
