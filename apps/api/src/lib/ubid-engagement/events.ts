import crypto from "crypto"

import type { EngagementEventType, SqlRunner } from "./types"

export interface RecordEventInput {
  type: EngagementEventType
  customer_id?: string | null
  session_ref?: string | null
  ref_type?: string | null
  ref_id?: string | null
  metadata?: Record<string, unknown>
}

/**
 * Record an engagement event.
 *
 * 🔑 Recording can never break browsing. A lost event is a gap in a shelf's
 * ranking; a thrown error in a view handler is a buyer who cannot see the
 * product. The same trade the price-history recorder makes, and acceptable for
 * the same reason: the gap is detectable, because every surface that reads
 * these events reads them as counts that can be reconciled against orders.
 */
export const recordEvent = async (
  knex: SqlRunner,
  input: RecordEventInput
): Promise<boolean> => {
  if (!input.customer_id && !input.session_ref) {
    // Unattributable: it could not be capped or de-duplicated later.
    return false
  }
  try {
    await knex.raw(
      `INSERT INTO ubid_engagement_event
         (customer_id, session_ref, type, ref_type, ref_id, metadata)
       VALUES (:c, :s, :t, :rt, :ri, CAST(:md AS jsonb))`,
      {
        c: input.customer_id ?? null,
        s: input.session_ref ?? null,
        t: input.type,
        rt: input.ref_type ?? null,
        ri: input.ref_id ?? null,
        md: JSON.stringify(input.metadata ?? {}),
      }
    )
    return true
  } catch {
    return false
  }
}

/** How many times this actor did this, inside a window. Powers per-day caps. */
export const countEvents = async (
  knex: SqlRunner,
  args: {
    type: EngagementEventType
    customer_id?: string | null
    session_ref?: string | null
    since: Date
  }
): Promise<number> => {
  const { rows } = await knex.raw(
    `SELECT count(*)::int AS c FROM ubid_engagement_event
      WHERE type = :t
        AND occurred_at >= :since
        AND ((:c)::text IS NOT NULL AND customer_id = :c
          OR (:s)::text IS NOT NULL AND session_ref = :s)`,
    {
      t: args.type,
      c: args.customer_id ?? null,
      s: args.session_ref ?? null,
      since: args.since,
    }
  )
  return Number(rows[0]?.c ?? 0)
}

export const newEventSession = () => `ubsess_${crypto.randomBytes(12).toString("hex")}`
