/**
 * The command line.
 *
 * Lives here rather than under ops/ for the same reason the schema guard's and
 * the FX gate's do: `pg` is installed in apps/api/node_modules and module
 * resolution follows the importing file. ops/honesty/check.ts is the entry
 * point a supervisor actually types.
 *
 * ⛔ Read-only, end to end. There is no "mark", no "fix" and no write of any
 * kind — not even a ledger row. A tool that can switch a flag off is a tool
 * that can switch one on.
 */

import fs from "fs"
import path from "path"

import pg from "pg"

import { runLivePass, type SqlRunner } from "./live"
import { render } from "./render"
import { runStaticPass } from "./scan"
import { combine } from "./verdict"
import { EXIT } from "./types"

export type Argv = {
  command: "check" | "help"
  json: boolean
  /** Skip the database half. Can report findings; can never report a pass. */
  staticOnly: boolean
}

export function parseArgv(args: string[]): Argv {
  return {
    command: args.includes("--help") || args.includes("-h") ? "help" : "check",
    json: args.includes("--json"),
    staticOnly: args.includes("--static-only"),
  }
}

export const HELP = `uBid honesty audit — every scarcity figure, timer and discount shown to a
buyer must read real data. This reports where that is not provable. It changes
nothing: no write, no migration, no flag.

  bun run ops/honesty/check.ts
  bun run ops/honesty/check.ts --json
  bun run ops/honesty/check.ts --static-only

Two passes
  static  the ten engagement surfaces named in
          apps/api/src/lib/ubid-honesty/surfaces.ts, for: Math.random, a
          numeric literal used as a floor on a displayed count, ?? 0 / || 0 on a
          count or price read, a catch answering 0 instead of null, a discount
          percentage computed outside substantiateDiscount, and a storefront
          timer reading the device clock. Each hit is a VIOLATION unless a
          person has acknowledged it by digest with a reason.
  live    read-only SELECTs: every buyer-visible PHP price has provenance
          (delegated to apps/api/src/lib/ubid-fx), and no enabled
          ubid_engagement_flag lacks the data its surface needs — welcome_wheel
          odds totalling exactly 1,000,000 ppm among them.

Options
  --json          emit the whole report as JSON
  --static-only   skip the live pass; the outcome can then only be NOT_CHECKED
  --help

Exit codes
  0  every declared surface was examined and holds
  1  a buyer-visible figure is not read from real data
  3  part of the surface was NOT examined. This is not a pass. It outranks 1,
     because a gate that reports success for something it did not look at is
     worse than no gate.

Connection
  DATABASE_URL, else apps/api/.env, else DB_HOST / DB_PORT / DB_USERNAME /
  DB_PASSWORD / DB_NAME.`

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

  const statics = runStaticPass(repoRoot)

  let live = {
    findings: [] as Awaited<ReturnType<typeof runLivePass>>["findings"],
    orphanFlagDeclarations: [] as string[],
    examinedFlags: [] as string[],
    disabledFlags: [] as string[],
  }

  if (!argv.staticOnly) {
    const client = new pg.Client(connection(repoRoot))
    try {
      await client.connect()
    } catch (error) {
      live.findings = [
        {
          pass: "LIVE",
          rule: "LIVE_UNREACHABLE",
          status: "COULD_NOT_CHECK",
          where: "database",
          detail: `could not connect: ${
            error instanceof Error ? error.message : String(error)
          }`,
          digest: "",
          why: null,
          remedy:
            "Nothing the storefront would currently show was verified against real " +
            "rows. Set DATABASE_URL or fix apps/api/.env and re-run.",
        },
      ]
    }

    if (live.findings.length === 0) {
      try {
        const db: SqlRunner = {
          query: (text, values) => client.query(text, values as unknown[]),
        }
        const result = await runLivePass(db)
        live = {
          findings: result.findings,
          orphanFlagDeclarations: result.orphanFlagDeclarations,
          examinedFlags: result.examinedFlags,
          disabledFlags: result.disabledFlags,
        }
      } finally {
        await client.end()
      }
    } else {
      await client.end().catch(() => undefined)
    }
  }

  const report = combine({
    findings: [...statics.findings, ...live.findings],
    coverage: statics.coverage,
    emptySurfaces: statics.emptySurfaces,
    seenDigests: statics.seenDigests,
    orphanFlagDeclarations: live.orphanFlagDeclarations,
    flagsExamined: live.examinedFlags,
    flagsDisabled: live.disabledFlags,
    staticOnly: argv.staticOnly,
  })

  process.stdout.write(
    argv.json
      ? `${JSON.stringify(
          report,
          (_k, v) => (v instanceof Set ? [...v] : v),
          2
        )}\n`
      : `${render(report)}\n`
  )

  return report.exitCode ?? EXIT.NOT_CHECKED
}
