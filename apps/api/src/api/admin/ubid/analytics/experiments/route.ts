import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Logger } from "@medusajs/framework/types"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import type { SqlRunner } from "../../../../../lib/ubid-analytics/types"
import {
  assignmentCounts,
  clientVariantAttempt,
  experimentFrom,
} from "../../../../../lib/ubid-analytics/variants"
import type { ExperimentDef } from "../../../../../lib/ubid-analytics/variants"
import { flagFor } from "../../../../../lib/ubid-engagement/flags"

/**
 * GET /admin/ubid/analytics/experiments — the A/B arms currently declared, and
 * how many customers sit in each.
 *
 * ⛔ OPERATOR ONLY, and the only surface that names an experiment at all.
 *
 * ⛔ THE SECRET IS NEVER RETURNED. Not the per-experiment salt, not the
 * environment pepper, not any customer's bucket. Returning the salt would make
 * every bucket computable by anyone who saw this response once, which is the
 * one property that stops a buyer shopping for the arm with the bigger reward.
 * `bucket_ppm` is stored per assignment for auditing; it is deliberately not
 * aggregated or exposed here.
 *
 * A flag with no `experiment` block is reported as having none — an absent
 * experiment is a real answer, not an empty one.
 */

/** Only flags whose config could sensibly carry a threshold or a reward size. */
const flagKeysFrom = (value: unknown): string[] => {
  const given = Array.isArray(value) ? value : [value]
  return Array.from(
    new Set(
      given
        .filter((v): v is string => typeof v === "string")
        .flatMap((v) => v.split(","))
        .map((v) => v.trim().toLowerCase())
        .filter((v) => v.length > 0)
    )
  )
}

const ALL_FLAG_KEYS = async (knex: SqlRunner): Promise<string[]> => {
  const { rows } = await knex.raw(`SELECT key FROM ubid_engagement_flag ORDER BY key`)
  return rows.map((r) => String(r.key))
}

export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const logger = req.scope.resolve<Logger>(ContainerRegistrationKeys.LOGGER)

  const query = (req.query ?? {}) as Record<string, unknown>

  const smuggled = clientVariantAttempt(query)
  if (smuggled) {
    return res.status(400).json({
      message: `"${smuggled}" is not accepted on this route. Assignment is decided server-side and is not addressable by a caller.`,
    })
  }

  try {
    const asked = flagKeysFrom(query.flag_key)
    const keys = asked.length ? asked : await ALL_FLAG_KEYS(knex)

    const experiments: Array<{
      flag_key: string
      enabled: boolean
      experiment: {
        key: string
        variants: Array<{ name: string; weight_ppm: number; config: Record<string, unknown> }>
      } | null
      /** Null when the count could not be read. Never silently zero. */
      assigned: Record<string, number> | null
    }> = []

    for (const flag_key of keys) {
      const flag = await flagFor(knex, flag_key)
      const def: ExperimentDef | null = experimentFrom(flag)
      experiments.push({
        flag_key,
        enabled: flag.enabled,
        experiment: def
          ? { key: def.key, variants: def.variants }
          : null,
        assigned: def ? await assignmentCounts(knex, def) : null,
      })
    }

    return res.json({ server_now: new Date().toISOString(), experiments })
  } catch (e) {
    logger.error(
      `[ubid-analytics] experiment listing failed: ${e instanceof Error ? e.message : String(e)}`
    )
    return res.status(500).json({ message: "The experiment listing could not be read." })
  }
}
