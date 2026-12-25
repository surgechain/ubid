import type { SqlRunner } from "./types"

export interface FlagState {
  key: string
  enabled: boolean
  config: Record<string, unknown>
}

/**
 * Flags fail CLOSED.
 *
 * An unknown key, a missing table, or a failed read all resolve to disabled. A
 * surface that cannot establish it is switched on must show nothing — the
 * alternative is a badge appearing because a query broke.
 */
export const flagFor = async (
  knex: SqlRunner,
  key: string
): Promise<FlagState> => {
  const off: FlagState = { key, enabled: false, config: {} }
  try {
    const { rows } = await knex.raw(
      `SELECT key, enabled, config FROM ubid_engagement_flag WHERE key = :k`,
      { k: key }
    )
    const row = rows[0]
    if (!row) return off
    return {
      key: String(row.key),
      enabled: row.enabled === true,
      config: (row.config ?? {}) as Record<string, unknown>,
    }
  } catch {
    return off
  }
}

/** A numeric threshold from a flag's config, or the given fallback. */
export const configInt = (
  flag: FlagState,
  name: string,
  fallback: number
): number => {
  const raw = flag.config[name]
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
    return raw
  }
  return fallback
}
