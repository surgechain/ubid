/**
 * The applied-migration ledger: ubid_migration.
 *
 * Without it, "has this been applied?" is answered by inference from the
 * schema, and inference cannot distinguish a migration someone deliberately
 * withheld from one that was forgotten. Both look identical — absent — which
 * is precisely the distinction a supervisor needs before deciding whether to
 * run SQL against production.
 *
 * This module writes to exactly one table and only through markMigration. The
 * guard is a diagnostic: it never applies a migration, because a tool that
 * auto-applies hand-written SQL is how a half-written migration reaches
 * production.
 */

import type { SqlRunner } from "./probe"
import type { Ledger, LedgerRow, LedgerState } from "./types"

export const LEDGER_TABLE = "ubid_migration"
export const LEDGER_MIGRATION = "2026-12-25-ubid-migration-ledger.sql"

const str = (v: unknown): string => (typeof v === "string" ? v : String(v))
const nullableStr = (v: unknown): string | null => (v === null || v === undefined ? null : str(v))

export async function readLedger(db: SqlRunner, schema = "public"): Promise<Ledger> {
  const exists = await db.query(
    `SELECT 1
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p')`,
    [schema, LEDGER_TABLE]
  )
  if (exists.rows.length === 0) return { present: false, rows: [] }

  const result = await db.query(
    `SELECT filename, state, checksum, applied_at, evidence, note
       FROM ${LEDGER_TABLE} ORDER BY filename`
  )
  const rows: LedgerRow[] = result.rows.map((row) => ({
    filename: str(row.filename),
    state: str(row.state) === "WITHHELD" ? "WITHHELD" : "APPLIED",
    checksum: nullableStr(row.checksum),
    appliedAt: row.applied_at instanceof Date ? row.applied_at : null,
    evidence: str(row.evidence),
    note: nullableStr(row.note),
  }))
  return { present: true, rows }
}

export type MarkInput = {
  filename: string
  state: LedgerState
  checksum: string | null
  by: string
  note: string | null
}

export async function markMigration(db: SqlRunner, input: MarkInput): Promise<void> {
  await db.query(
    `INSERT INTO ${LEDGER_TABLE}
       (filename, state, checksum, applied_at, evidence, recorded_by, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (filename) DO UPDATE SET
       state = EXCLUDED.state,
       checksum = EXCLUDED.checksum,
       applied_at = EXCLUDED.applied_at,
       evidence = EXCLUDED.evidence,
       recorded_by = EXCLUDED.recorded_by,
       note = EXCLUDED.note,
       updated_at = now()`,
    [
      input.filename,
      input.state,
      input.checksum,
      input.state === "APPLIED" ? new Date() : null,
      input.state === "APPLIED" ? "MARKED_BY_OPERATOR" : "WITHHELD_DECLARED",
      input.by,
      input.note,
    ]
  )
}
