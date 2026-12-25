/**
 * Closing a team: the deterministic half of the feature.
 *
 * ⛔ CLOSING IS THE STORED WINDOW'S DECISION, AND THE DATABASE'S CLOCK.
 *
 * There is deliberately no `now` parameter anywhere in this file and no
 * `closeTeam(id, { force })`. A close is `state = 'FORMING' AND ends_at <=
 * now()` evaluated inside PostgreSQL, and the team guard trigger refuses the
 * transition outright while `ends_at` is still in the future — so a client, a
 * workflow, a cron job that drifted or a hand-written UPDATE cannot settle a
 * team early, however convinced it is that time has passed. A test cannot
 * either; it has to give the team a window that genuinely ended.
 *
 * 🔑 THE HEADCOUNT AT CLOSE IS THE ONE THAT PRICES THE DEAL. Not the headcount
 * when a buyer joined. Someone who joined when the team had two members and
 * was quoted the two-member price pays the five-member price if five turn up,
 * and the difference becomes a refund obligation. That is the whole point of a
 * group buy, and it is why the quote stored on a join is a CEILING rather than
 * a price.
 *
 * ── Why this is ONE statement ──────────────────────────────────────────────
 *
 * The pooled connection this module is handed cannot be trusted to hold a
 * transaction across calls — a `BEGIN` on a knex pool may land on a different
 * connection than the statements that follow (the same reasoning as
 * ubid-missions/claim.ts). So the lock, the count, the tier lookup, the state
 * write and the refund obligations are a single statement with data-modifying
 * CTEs. Either a team closes with its obligations recorded, or nothing happens.
 *
 * `FOR UPDATE SKIP LOCKED` makes two closers running at once safe: the second
 * re-evaluates the `state = 'FORMING'` predicate after the lock and finds
 * nothing, so a team closes exactly once. If one ever did slip through, the
 * guard trigger refuses to rewrite a recorded outcome, so the worst case is an
 * error rather than a second, different answer.
 */

import type { CloseResult, SqlRunner, TeamState } from "./types"
import { GroupBuyRejected } from "./errors"

/**
 * The close.
 *
 * `scope` is a SQL fragment, never a value: the only values that reach the
 * statement are bound. It exists because `closeTeam` and `closeDueTeams` are
 * the same operation over a different working set, and duplicating this
 * statement would be duplicating the rule.
 */
const CLOSE_SQL = (scope: string) => `
WITH due AS (
  SELECT t.id, t.target_count, t.currency_code
    FROM ubid_groupbuy_team t
   WHERE t.state = 'FORMING'
     -- ⛔ The window, as stored, against the database clock.
     AND t.ends_at <= now()
     ${scope}
   ORDER BY t.ends_at ASC
   LIMIT :limit
   FOR UPDATE SKIP LOCKED
),
counted AS (
  -- ⛔ The real count of join rows. This is the figure that decides both the
  -- outcome and the price.
  SELECT d.*,
         (SELECT count(*)::int FROM ubid_groupbuy_join j WHERE j.team_id = d.id) AS headcount
    FROM due d
),
priced AS (
  -- The tier in force AT THE CLOSING HEADCOUNT: highest min_headcount at or
  -- below it. Null for a team nobody joined, which has nothing to price.
  SELECT c.*, tr.id AS tier_id, tr.unit_price_minor
    FROM counted c
    LEFT JOIN LATERAL (
      SELECT tt.id, tt.unit_price_minor
        FROM ubid_groupbuy_tier tt
       WHERE tt.team_id = c.id AND tt.min_headcount <= c.headcount
       ORDER BY tt.min_headcount DESC
       LIMIT 1
    ) tr ON true
),
closed AS (
  UPDATE ubid_groupbuy_team t
     SET state = CASE WHEN p.headcount >= t.target_count THEN 'MET' ELSE 'FAILED' END,
         closed_at = now(),
         final_headcount = p.headcount,
         final_tier_id = CASE WHEN p.headcount > 0 THEN p.tier_id ELSE NULL END,
         final_unit_price_minor = CASE WHEN p.headcount > 0 THEN p.unit_price_minor ELSE NULL END
    FROM priced p
   WHERE t.id = p.id
  RETURNING t.id, t.state, t.final_headcount, t.target_count,
            t.final_unit_price_minor, t.final_tier_id, t.closed_at, t.currency_code
),
obligations AS (
  -- 💰 What is owed, written in the same statement as the outcome. The
  -- deferred constraint trigger on the team refuses a FAILED team that has not
  -- recorded an obligation for every member, so this cannot be skipped.
  --
  -- The id is derived from the join id rather than random, so a retry produces
  -- the same row and collides instead of double-refunding.
  INSERT INTO ubid_groupbuy_refund_obligation
    (id, team_id, join_id, customer_id, currency_code, reason,
     quoted_minor, settled_price_minor, amount_minor, collected_minor)
  SELECT 'ubgbo_' || md5(j.id),
         c.id, j.id, j.customer_id, c.currency_code,
         CASE WHEN c.state = 'FAILED' THEN 'TEAM_FAILED' ELSE 'TIER_IMPROVED' END,
         j.quoted_minor,
         -- A failed team means the sale never happened, so the buyer owes
         -- nothing and the whole quote comes back.
         CASE WHEN c.state = 'FAILED' THEN 0 ELSE c.final_unit_price_minor END,
         j.quoted_minor - CASE WHEN c.state = 'FAILED' THEN 0 ELSE c.final_unit_price_minor END,
         -- 💰 What was actually taken. Zero while payments are parked.
         j.collected_minor
    FROM closed c
    JOIN ubid_groupbuy_join j ON j.team_id = c.id
   WHERE c.state = 'FAILED'
      -- On a team that MET, only the members quoted above the price that ended
      -- up applying are owed anything.
      OR j.quoted_minor > c.final_unit_price_minor
  ON CONFLICT (join_id) DO NOTHING
  RETURNING team_id
)
SELECT c.id AS team_id, c.state, c.final_headcount, c.target_count,
       c.final_unit_price_minor, c.final_tier_id, c.closed_at,
       (SELECT count(*)::int FROM obligations o WHERE o.team_id = c.id) AS obligations_written
  FROM closed c
`

const rowToResult = (r: Record<string, unknown>): CloseResult => ({
  team_id: String(r.team_id),
  state: String(r.state) as Extract<TeamState, "MET" | "FAILED">,
  final_headcount: Number(r.final_headcount),
  target_count: Number(r.target_count),
  final_unit_price_minor:
    r.final_unit_price_minor === null || r.final_unit_price_minor === undefined
      ? null
      : Number(r.final_unit_price_minor),
  final_tier_id: r.final_tier_id ? String(r.final_tier_id) : null,
  closed_at: (r.closed_at instanceof Date ? r.closed_at : new Date(String(r.closed_at))).toISOString(),
  obligations_written: Number(r.obligations_written ?? 0),
})

/**
 * Close every team whose window has run out.
 *
 * This is the only driver. It is meant to be called from a scheduled job; it is
 * idempotent, so running it twice, or twice at once, closes each team once.
 */
export const closeDueTeams = async (
  knex: SqlRunner,
  limit = 100
): Promise<CloseResult[]> => {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new GroupBuyRejected(`a close batch needs a positive limit, got ${String(limit)}`)
  }
  const { rows } = await knex.raw(CLOSE_SQL(""), { limit })
  return rows.map(rowToResult)
}

/**
 * Close one team, IF its stored window has already ended.
 *
 * Returns null when it has not — which is the honest answer to "close this
 * team now", not an error, because there is nothing wrong with asking about a
 * team that is still running. There is no parameter that overrides the window:
 * a client holding a team id cannot end a deal early with this, and neither
 * can anything else.
 */
export const closeTeam = async (
  knex: SqlRunner,
  team_id: string
): Promise<CloseResult | null> => {
  if (!team_id) throw new GroupBuyRejected("a close needs a team")
  const { rows } = await knex.raw(CLOSE_SQL("AND t.id = :team_id"), {
    team_id,
    limit: 1,
  })
  return rows[0] ? rowToResult(rows[0]) : null
}

/**
 * MET → SETTLED.
 *
 * 💰 Refused while any refund obligation on the team is still OWED. A team is
 * not settled while uBid still owes somebody money, and with payments parked
 * every obligation is either OWED or NOT_COLLECTABLE — so until a provider
 * exists, this will only ever settle teams whose obligations were closed out as
 * "nothing was collected". That is the correct behaviour, not a limitation to
 * work around.
 */
export const settleTeam = async (
  knex: SqlRunner,
  team_id: string
): Promise<{ settled: boolean; open_obligations: number }> => {
  if (!team_id) throw new GroupBuyRejected("a settlement needs a team")
  const { rows } = await knex.raw(
    `SELECT count(*)::int AS open
       FROM ubid_groupbuy_refund_obligation
      WHERE team_id = :t AND state = 'OWED'`,
    { t: team_id }
  )
  const open = Number(rows[0]?.open ?? 0)
  if (open > 0) return { settled: false, open_obligations: open }

  const { rows: done } = await knex.raw(
    `UPDATE ubid_groupbuy_team SET state = 'SETTLED'
      WHERE id = :t AND state = 'MET'
      RETURNING id`,
    { t: team_id }
  )
  return { settled: done.length > 0, open_obligations: 0 }
}
