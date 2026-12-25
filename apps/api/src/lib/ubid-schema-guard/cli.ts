/**
 * The command line. Lives here rather than under ops/ only because `pg` is
 * installed in apps/api/node_modules and module resolution follows the file
 * that imports it; ops/schema-guard/check.ts is the entry point a supervisor
 * actually types.
 */

import fs from "fs"
import path from "path"

import pg from "pg"

import { checksumOf } from "./parse"
import { LEDGER_TABLE, markMigration, readLedger } from "./ledger"
import { probeSchema } from "./probe"
import type { SqlRunner } from "./probe"
import { render } from "./render"
import { expectationsFor, runGuard } from "./index"
import { isPresent } from "./verdict"
import type { LedgerState } from "./types"

export type Argv = {
  command: "check" | "mark" | "help"
  file: string | null
  state: LedgerState | null
  by: string | null
  reason: string | null
  strict: boolean
  allowUnaccounted: boolean
  json: boolean
  migrationsDir: string | null
}

const flagValue = (args: string[], flag: string): string | null => {
  const i = args.indexOf(flag)
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null
}

export function parseArgv(args: string[]): Argv {
  const positional = args.filter((a) => !a.startsWith("-"))
  const isMark = positional[0] === "mark"
  return {
    command: args.includes("--help") || args.includes("-h") ? "help" : isMark ? "mark" : "check",
    file: isMark ? (positional[1] ?? null) : null,
    state: args.includes("--withheld") ? "WITHHELD" : args.includes("--applied") ? "APPLIED" : null,
    by: flagValue(args, "--by"),
    reason: flagValue(args, "--reason"),
    strict: args.includes("--strict"),
    allowUnaccounted: args.includes("--allow-unaccounted"),
    json: args.includes("--json"),
    migrationsDir: flagValue(args, "--migrations"),
  }
}

export const HELP = `uBid schema guard — reports whether the configured database has the schema
that committed code depends on. It applies nothing.

  bun run ops/schema-guard/check.ts [options]
  bun run ops/schema-guard/check.ts mark <migration.sql> --applied  --by <who>
  bun run ops/schema-guard/check.ts mark <migration.sql> --withheld --by <who> --reason "<why>"

Options
  --strict              treat a withheld migration as a failure too
  --allow-unaccounted   warn about unaccounted statements instead of failing
  --json                emit the report as JSON
  --migrations <dir>    override the migrations directory
  --help

Exit codes
  0  every declared object is present
  1  an object committed code depends on is absent, or an applied file changed
  2  a migration statement is not accounted for by the guard's coverage list
  3  the guard could not check the database — this is NOT a pass

Connection
  DATABASE_URL, else apps/api/.env, else DB_HOST / DB_PORT / DB_USERNAME /
  DB_PASSWORD / DB_NAME.

The only table this tool ever writes is ${LEDGER_TABLE}, and only via "mark".`

/**
 * "The configured database" means the one the API runs against, so when the
 * environment does not carry DATABASE_URL the guard reads the same apps/api/.env
 * that Medusa does. Checking a different database from the one the code talks to
 * would make a pass meaningless.
 */
export function databaseUrlFrom(envFile: string): string | null {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL
  if (!fs.existsSync(envFile)) return null
  for (const line of fs.readFileSync(envFile, "utf8").split("\n")) {
    const m = /^\s*DATABASE_URL\s*=\s*(.*)$/.exec(line)
    if (m) return m[1].trim().replace(/^["']|["']$/g, "")
  }
  return null
}

const connection = (repoRoot: string): pg.ClientConfig => {
  const url = databaseUrlFrom(path.join(repoRoot, "apps", "api", ".env"))
  if (url) return { connectionString: url }
  return {
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME ?? "mercur",
  }
}

async function runMark(db: SqlRunner, argv: Argv, migrationsDir: string): Promise<number> {
  if (!argv.file) {
    process.stderr.write("mark needs a migration filename.\n")
    return 64
  }
  if (!argv.state) {
    process.stderr.write("mark needs --applied or --withheld.\n")
    return 64
  }
  if (!argv.by) {
    process.stderr.write("mark needs --by <who>: a ledger row with no author is hearsay.\n")
    return 64
  }
  if (argv.state === "WITHHELD" && !argv.reason) {
    process.stderr.write(
      "mark --withheld needs --reason: a withheld migration is only distinguishable from a\n" +
        "forgotten one by the recorded reason.\n"
    )
    return 64
  }

  const file = path.basename(argv.file)
  const full = path.join(migrationsDir, file)
  if (!fs.existsSync(full)) {
    process.stderr.write(`${full} does not exist.\n`)
    return 66
  }

  const ledger = await readLedger(db)
  if (!ledger.present) {
    process.stderr.write(
      `${LEDGER_TABLE} does not exist. Apply ops/migrations/2026-12-25-ubid-migration-ledger.sql first.\n`
    )
    return 1
  }

  if (argv.state === "APPLIED") {
    // Marking a file applied whose objects are not in the database would write
    // the exact lie this ledger exists to prevent.
    const snapshot = await probeSchema(db)
    const expectation = expectationsFor(migrationsDir).find((e) => e.migration === file)
    const absent = (expectation?.requirements ?? []).filter((r) => !isPresent(r, snapshot))
    if (absent.length > 0) {
      process.stderr.write(
        `refusing to mark ${file} applied: ${absent.length} of ` +
          `${expectation?.requirements.length ?? 0} declared object(s) are absent.\n` +
          "Apply the migration first, then mark it.\n"
      )
      return 1
    }
  }

  await markMigration(db, {
    filename: file,
    state: argv.state,
    checksum: checksumOf(fs.readFileSync(full, "utf8")),
    by: argv.by,
    note: argv.reason,
  })
  process.stdout.write(`${LEDGER_TABLE}: ${file} recorded as ${argv.state}.\n`)
  return 0
}

export async function main(args: string[], repoRoot: string): Promise<number> {
  const argv = parseArgv(args)
  if (argv.command === "help") {
    process.stdout.write(`${HELP}\n`)
    return 0
  }

  const migrationsDir = argv.migrationsDir ?? path.join(repoRoot, "ops", "migrations")
  const client = new pg.Client(connection(repoRoot))

  try {
    await client.connect()
  } catch (error) {
    process.stdout.write(
      "uBid schema guard\nDID NOT CHECK — could not connect to the database.\n" +
        `  reason: ${error instanceof Error ? error.message : String(error)}\n\n` +
        "Treat this exactly as you would a failure: no object was confirmed present.\n"
    )
    return 3
  }

  try {
    if (argv.command === "mark") return await runMark(client, argv, migrationsDir)

    const report = await runGuard({
      migrationsDir,
      db: client,
      strict: argv.strict,
      allowUnaccounted: argv.allowUnaccounted,
    })
    const relative = path.relative(repoRoot, migrationsDir) || migrationsDir
    process.stdout.write(
      argv.json
        ? `${JSON.stringify(report, (_k, v) => (v instanceof Set || v instanceof Map ? [...v] : v), 2)}\n`
        : `${render(report, relative)}\n`
    )
    return report.exitCode
  } finally {
    await client.end()
  }
}
