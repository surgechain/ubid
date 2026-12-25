/**
 * F-38 · The command line.
 *
 * Lives here rather than under ops/ for the same reason the schema guard's
 * does: `pg` is installed in apps/api/node_modules and module resolution
 * follows the importing file. ops/fx/check.ts is the entry point an operator
 * actually types.
 *
 * It reads. It applies no migration and writes nothing to any table.
 */

import fs from "fs"
import path from "path"

import pg from "pg"

import { assessLaunchGate, exitCodeFor, EXIT_UNCHECKED } from "./assert"
import { render } from "./render"
import type { SqlRunner } from "./sql"

export type Argv = {
  command: "check" | "help"
  json: boolean
  /** Report findings but always exit 0. For a dashboard, never for a release. */
  warnOnly: boolean
}

export function parseArgv(args: string[]): Argv {
  return {
    command: args.includes("--help") || args.includes("-h") ? "help" : "check",
    json: args.includes("--json"),
    warnOnly: args.includes("--warn-only"),
  }
}

export const HELP = `uBid FX provenance gate — reports whether every buyer-visible PHP price
traces to a real seller-set price or a recorded FX observation carrying a rate,
a source and the date it was observed. It applies nothing and writes nothing.

  bun run ops/fx/check.ts
  bun run ops/fx/check.ts --json
  bun run ops/fx/check.ts --warn-only

Options
  --json        emit the verdict and the full report as JSON
  --warn-only   print the report but exit 0 regardless (dashboards, not releases)
  --help

Exit codes
  0  every buyer-visible PHP price is provenanced and no unexplained constant
     ratio reaches a buyer
  1  the gate FAILS — an UNKNOWN or multiplier-derived buyer-visible PHP price
  3  the gate could not be checked (no database, or the provenance schema is
     absent). This is NOT a pass.

Connection
  DATABASE_URL, else apps/api/.env, else DB_HOST / DB_PORT / DB_USERNAME /
  DB_PASSWORD / DB_NAME.

Ruling: ADR-004 ruling 8, "No invented foreign exchange"; owner 2026-12-25 —
PHP prices come from a real seller-set price or a recorded FX source with a
rate and a date. Never a multiplier.`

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

export async function main(args: string[], repoRoot: string): Promise<number> {
  const argv = parseArgv(args)
  if (argv.command === "help") {
    process.stdout.write(`${HELP}\n`)
    return 0
  }

  const client = new pg.Client(connection(repoRoot))
  try {
    await client.connect()
  } catch (error: unknown) {
    process.stderr.write(
      `Could not connect, so the F-38 gate was NOT checked: ${
        error instanceof Error ? error.message : String(error)
      }\n`
    )
    return EXIT_UNCHECKED
  }

  try {
    const db: SqlRunner = {
      query: (text, values) => client.query(text, values as unknown[]),
    }
    const verdict = await assessLaunchGate(db)
    process.stdout.write(
      argv.json
        ? `${JSON.stringify(verdict, null, 2)}\n`
        : `${render(verdict)}\n`
    )
    return argv.warnOnly ? 0 : exitCodeFor(verdict)
  } finally {
    await client.end()
  }
}
