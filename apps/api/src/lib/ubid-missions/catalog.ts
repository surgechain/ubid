import type { MissionDefinition, MissionPeriod, SqlRunner } from "./types"

/**
 * The mission catalogue, read from the database.
 *
 * Titles, targets, reward sizes and periods are config rows, not constants in
 * this file: the owner still has to rule on reward sizes, and a reward size
 * that lives in code is a deploy away from every change.
 *
 * Fail closed: a catalogue that cannot be read is an empty catalogue, and an
 * empty catalogue pays nothing and shows nothing.
 */
export const missionCatalog = async (
  knex: SqlRunner
): Promise<MissionDefinition[]> => {
  try {
    const { rows } = await knex.raw(
      `SELECT key, title, target_count, reward_minor, currency_code, period, sort_order
         FROM ubid_mission
        WHERE enabled = true
        ORDER BY sort_order ASC, key ASC`
    )
    return rows.map((r) => ({
      key: String(r.key),
      title: String(r.title),
      target_count: Number(r.target_count),
      reward_minor: Number(r.reward_minor),
      currency_code: String(r.currency_code),
      period: String(r.period) as MissionPeriod,
      sort_order: Number(r.sort_order),
    }))
  } catch {
    return []
  }
}

/** One mission by key, or null. Only ENABLED missions are findable. */
export const missionByKey = async (
  knex: SqlRunner,
  key: string
): Promise<MissionDefinition | null> => {
  const all = await missionCatalog(knex)
  return all.find((m) => m.key === key) ?? null
}
