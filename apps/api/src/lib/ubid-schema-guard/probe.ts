/**
 * One read-only snapshot of what the database actually has.
 *
 * Every catalogue query runs before anything is compared, and `probed` is set
 * only once all of them have returned. A snapshot that never completed must be
 * incapable of producing a pass: the failure this guard exists to prevent is
 * code trusting a schema nobody looked at, and a guard that trusts an empty
 * answer is the same bug one level up.
 */

import type { SchemaSnapshot } from "./types"

export type SqlRunner = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>
}

export const emptySnapshot = (schema: string): SchemaSnapshot => ({
  probed: false,
  schema,
  tables: new Set<string>(),
  views: new Set<string>(),
  columns: new Map<string, Set<string>>(),
  notNull: new Map<string, Set<string>>(),
  constraints: new Set<string>(),
  indexes: new Set<string>(),
  triggers: new Set<string>(),
  functions: new Set<string>(),
})

const str = (v: unknown): string => (typeof v === "string" ? v : String(v))

const addTo = (m: Map<string, Set<string>>, key: string, value: string): void => {
  const existing = m.get(key)
  if (existing) existing.add(value)
  else m.set(key, new Set([value]))
}

export async function probeSchema(db: SqlRunner, schema = "public"): Promise<SchemaSnapshot> {
  const snapshot = emptySnapshot(schema)

  const relations = await db.query(
    `SELECT c.relname, c.relkind
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m')`,
    [schema]
  )
  for (const row of relations.rows) {
    const name = str(row.relname)
    const kind = str(row.relkind)
    if (kind === "v" || kind === "m") snapshot.views.add(name)
    else snapshot.tables.add(name)
  }

  const columns = await db.query(
    `SELECT table_name, column_name, is_nullable
       FROM information_schema.columns
      WHERE table_schema = $1`,
    [schema]
  )
  for (const row of columns.rows) {
    const table = str(row.table_name)
    const column = str(row.column_name)
    addTo(snapshot.columns, table, column)
    if (str(row.is_nullable) === "NO") addTo(snapshot.notNull, table, column)
  }

  const constraints = await db.query(
    `SELECT con.conname, rel.relname
       FROM pg_constraint con
       JOIN pg_class rel ON rel.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = rel.relnamespace
      WHERE n.nspname = $1`,
    [schema]
  )
  for (const row of constraints.rows) {
    snapshot.constraints.add(`${str(row.relname)}.${str(row.conname)}`)
  }

  const indexes = await db.query(
    `SELECT indexname FROM pg_indexes WHERE schemaname = $1`,
    [schema]
  )
  for (const row of indexes.rows) snapshot.indexes.add(str(row.indexname))

  const triggers = await db.query(
    `SELECT t.tgname, rel.relname
       FROM pg_trigger t
       JOIN pg_class rel ON rel.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = rel.relnamespace
      WHERE n.nspname = $1 AND NOT t.tgisinternal`,
    [schema]
  )
  for (const row of triggers.rows) {
    snapshot.triggers.add(`${str(row.relname)}.${str(row.tgname)}`)
  }

  const functions = await db.query(
    `SELECT p.proname
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1`,
    [schema]
  )
  for (const row of functions.rows) snapshot.functions.add(str(row.proname))

  snapshot.probed = true
  return snapshot
}
