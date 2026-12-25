/**
 * The harness schema is CLONED FROM THE LIVE DATABASE, not written by hand.
 *
 * Four features shipped dead today because a test harness declared a schema
 * that resembled the real one. So this file declares nothing: it reads
 * pg_attribute on the live database for the tables the gate touches and emits
 * the CREATE TABLE statements that database would. Column names, exact types,
 * NOT NULL and defaults all come from the live catalogue, so a query that
 * works here works there — and, just as importantly, an INSERT that forgets
 * `price.raw_amount` (NOT NULL jsonb on the live `price`) fails here exactly
 * as it would in production.
 *
 * If the live database cannot be reached, or a table the gate reads is absent
 * from it, this THROWS. A harness that silently falls back to an invented
 * schema is the defect, not the mitigation.
 *
 * Deliberately NOT cloned:
 *   * The three ubid_price_recorder_* triggers on `price` and
 *     ubid_record_price_change(). The gate never writes to `price`, and a
 *     harness that recreated an append-only history recorder would let a test
 *     prove nothing about a tool whose whole point is that it writes no
 *     history. Their absence is asserted in the spec.
 *   * Foreign keys between upstream tables, so a test can build a minimal
 *     population without the whole Medusa object graph. Primary keys ARE
 *     cloned, because they are what stops a detector from double-counting.
 */

import type { Client } from "pg"

/** Every upstream table ubid_php_price_provenance and the gate's reads touch. */
export const HARNESS_TABLES = [
  "price",
  "price_rule",
  "price_set",
  "price_list",
  "product",
  "product_variant",
  "product_variant_price_set",
  "offer",
  "product_category",
  "product_category_product",
  "seller",
] as const

interface LiveColumn {
  table: string
  column: string
  type: string
  notnull: boolean
  default: string | null
}

export async function readLiveColumns(
  live: Client,
  tables: readonly string[] = HARNESS_TABLES
): Promise<LiveColumn[]> {
  const { rows } = await live.query(
    `SELECT c.relname                                  AS table,
            a.attname                                  AS column,
            format_type(a.atttypid, a.atttypmod)       AS type,
            a.attnotnull                               AS notnull,
            pg_get_expr(d.adbin, d.adrelid)            AS default
       FROM pg_attribute a
       JOIN pg_class c      ON c.oid = a.attrelid
       JOIN pg_namespace n  ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE n.nspname = 'public'
        AND c.relkind = 'r'
        AND c.relname = ANY($1::text[])
        AND a.attnum > 0
        AND NOT a.attisdropped
      ORDER BY c.relname, a.attnum`,
    [[...tables]]
  )
  return rows.map((r) => ({
    table: String(r.table),
    column: String(r.column),
    type: String(r.type),
    notnull: r.notnull === true,
    default: r.default === null ? null : String(r.default),
  }))
}

async function readPrimaryKeys(
  live: Client,
  tables: readonly string[]
): Promise<Map<string, string[]>> {
  const { rows } = await live.query(
    `SELECT c.relname AS table,
            (SELECT array_agg(a.attname::text ORDER BY k.ord)::text[]
               FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a
                 ON a.attrelid = con.conrelid AND a.attnum = k.attnum) AS cols
       FROM pg_constraint con
       JOIN pg_class c     ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND con.contype = 'p'
        AND c.relname = ANY($1::text[])`,
    [[...tables]]
  )
  const out = new Map<string, string[]>()
  for (const r of rows) {
    const cols = r.cols
    out.set(String(r.table), Array.isArray(cols) ? (cols as string[]) : [])
  }
  return out
}

/**
 * The CREATE TABLE statements for `tables`, exactly as the live database has
 * them (minus triggers and foreign keys — see the header).
 */
export async function liveSchemaDdl(
  live: Client,
  tables: readonly string[] = HARNESS_TABLES
): Promise<string> {
  const columns = await readLiveColumns(live, tables)
  if (columns.length === 0) {
    throw new Error(
      "The live database returned no columns for the harness tables. " +
        "Refusing to invent a schema: set DATABASE_URL (or DB_* / apps/api/.env) " +
        "to the database the API runs against."
    )
  }
  const pks = await readPrimaryKeys(live, tables)

  const byTable = new Map<string, LiveColumn[]>()
  for (const col of columns) {
    const list = byTable.get(col.table) ?? []
    list.push(col)
    byTable.set(col.table, list)
  }

  const missing = tables.filter((t) => !byTable.has(t))
  if (missing.length > 0) {
    throw new Error(
      `The live database has no table(s) ${missing.join(", ")}, which the ` +
        `F-38 gate reads. The harness will not substitute its own.`
    )
  }

  const statements: string[] = []
  for (const table of tables) {
    const cols = byTable.get(table)!
    const defs = cols.map((c) => {
      const parts = [`  "${c.column}" ${c.type}`]
      if (c.default !== null) parts.push(`DEFAULT ${c.default}`)
      if (c.notnull) parts.push("NOT NULL")
      return parts.join(" ")
    })
    const pk = pks.get(table)
    if (pk && pk.length > 0) {
      defs.push(`  PRIMARY KEY (${pk.map((c) => `"${c}"`).join(", ")})`)
    }
    statements.push(`CREATE TABLE "${table}" (\n${defs.join(",\n")}\n);`)
  }
  return statements.join("\n\n")
}

/** Triggers live on the real `price`; the harness must have none. */
export async function triggerNamesOn(
  db: Client,
  table: string
): Promise<string[]> {
  const { rows } = await db.query(
    `SELECT t.tgname
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relname = $1 AND NOT t.tgisinternal`,
    [table]
  )
  return rows.map((r) => String(r.tgname))
}
