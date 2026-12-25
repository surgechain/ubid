/**
 * uBid schema guard — does the configured database have the schema the
 * committed code depends on?
 *
 * Read-only against everything except its own ledger table. It never applies a
 * migration: it names the file and stops.
 */

import fs from "fs"
import path from "path"

import { buildExpectations } from "./parse"
import type { MigrationFile } from "./parse"
import { probeSchema, emptySnapshot } from "./probe"
import type { SqlRunner } from "./probe"
import { readLedger } from "./ledger"
import { evaluate } from "./verdict"
import type { GuardReport, MigrationExpectation } from "./types"

export { buildExpectations, checksumOf, digestOf, classifyStatement } from "./parse"
export { probeSchema, emptySnapshot } from "./probe"
export type { SqlRunner } from "./probe"
export { readLedger, markMigration, LEDGER_TABLE, LEDGER_MIGRATION } from "./ledger"
export { evaluate, isPresent, describe } from "./verdict"
export { render } from "./render"
export { DECLARED_REQUIREMENTS, ACKNOWLEDGED_STATEMENTS, COVERAGE_LIMITS } from "./declared"
export * from "./types"

export function readMigrations(dir: string): MigrationFile[] {
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({ name, sql: fs.readFileSync(path.join(dir, name), "utf8") }))
}

export const expectationsFor = (dir: string): MigrationExpectation[] =>
  buildExpectations(readMigrations(dir))

export type GuardOptions = {
  migrationsDir: string
  db: SqlRunner
  schema?: string
  strict?: boolean
  allowUnaccounted?: boolean
}

export async function runGuard(options: GuardOptions): Promise<GuardReport> {
  const schema = options.schema ?? "public"
  const expectations = expectationsFor(options.migrationsDir)
  const strict = options.strict ?? false
  const allowUnaccounted = options.allowUnaccounted ?? false

  try {
    const snapshot = await probeSchema(options.db, schema)
    const ledger = await readLedger(options.db, schema)
    return evaluate({ expectations, snapshot, ledger, strict, allowUnaccounted })
  } catch (error) {
    // Anything that stops the probe — a refused connection, a missing database,
    // a revoked catalogue grant — leaves the question unanswered. It is not a
    // pass and it is not a failure of the schema; it is a failure to look.
    return evaluate({
      expectations,
      snapshot: emptySnapshot(schema),
      ledger: { present: false, rows: [] },
      strict,
      allowUnaccounted,
      probeError: error instanceof Error ? error.message : String(error),
    })
  }
}
