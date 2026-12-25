/**
 * The command line behind ops/tax/preflight.ts and ops/tax/activate.ts.
 *
 * It lives here rather than under ops/ for the same reason
 * apps/api/src/lib/ubid-schema-guard/cli.ts does: `pg` is installed in
 * apps/api/node_modules and module resolution follows the importing file. The
 * entry points under ops/tax/ are what an operator actually types.
 *
 * Two commands and one rule between them: `preflight` only reads, and
 * `activate` only writes what a ruling the operator supplied says. Neither has
 * a default rate, a default pricing mode or a default anything else; every
 * parameter is required and ./ruling.ts refuses the set if one is missing.
 *
 * `activate plan` exists because the honest thing to do before running a
 * transaction that applies three migrations to a production database is to
 * print it. The text `plan` emits is byte-for-byte the text `apply` runs.
 */

import fs from "fs"
import path from "path"

import pg from "pg"

import {
  ACTIVATION_MIGRATION,
  buildActivationPlan,
  PH_VAT_MIGRATION,
  WITHHELD_MIGRATIONS,
} from "./activation"
import { preflight, renderPreflight } from "./preflight"
import { parseRuling } from "./ruling"
import type { PricingMode, SqlRunner } from "./types"

export const EXIT = {
  /** Nothing would break, or the activation committed. */
  OK: 0,
  /** Applying as-is would refuse carts, or the activation was refused. */
  WOULD_BREAK: 1,
  /** The caller's parameters were incomplete or invalid. */
  BAD_USAGE: 64,
  /** The database could not be reached. This is NOT a pass. */
  NOT_CHECKED: 3,
} as const

export type Argv = {
  command: "preflight" | "plan" | "apply" | "help"
  rateBps: string | null
  mode: string | null
  by: string | null
  values: Record<string, string>
  rulingOnly: boolean
  json: boolean
  sampleLimit: number | null
  migrationsDir: string | null
  yes: boolean
}

const flagValue = (args: string[], flag: string): string | null => {
  const i = args.indexOf(flag)
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null
}

/** `--field value` pairs that become ruling parameters. */
const RULING_FLAGS: Record<string, string> = {
  "--jurisdiction": "jurisdiction",
  "--scope": "scope",
  "--rate-bps": "rate_bps",
  "--mode": "pricing_mode",
  "--taxpayer": "statutory_taxpayer",
  "--registration": "registration_state",
  "--tin": "tin",
  "--ruling-ref": "ruling_ref",
  "--ruled-by": "ruled_by",
  "--tax-rate-id": "tax_rate_id",
  "--tax-rate-code": "tax_rate_code",
  "--tax-rate-name": "tax_rate_name",
}

export function parseArgv(args: string[]): Argv {
  const positional = args.filter((a) => !a.startsWith("-"))
  const first = positional[0]

  const values: Record<string, string> = {}
  for (const [flag, field] of Object.entries(RULING_FLAGS)) {
    const value = flagValue(args, flag)
    if (value !== null) values[field] = value
  }

  const command: Argv["command"] =
    args.includes("--help") || args.includes("-h")
      ? "help"
      : first === "plan"
        ? "plan"
        : first === "apply"
          ? "apply"
          : "preflight"

  const sampleLimit = flagValue(args, "--sample-limit")

  return {
    command,
    rateBps: values.rate_bps ?? null,
    mode: values.pricing_mode ?? null,
    by: flagValue(args, "--by"),
    values,
    rulingOnly: args.includes("--ruling-only"),
    json: args.includes("--json"),
    sampleLimit: sampleLimit === null ? null : Number(sampleLimit),
    migrationsDir: flagValue(args, "--migrations"),
    yes: args.includes("--yes"),
  }
}

export const HELP = `uBid tax activation.

The three tax migrations are deliberately UNAPPLIED. Applying them alone opts
every seeded jurisdiction into governance with no ruling behind it, which
refuses every cart in those jurisdictions — cart CREATION, not just checkout.
These commands exist so that applying them and ruling them is one act.

  bun run ops/tax/preflight.ts [--rate-bps <n> --mode INCLUSIVE|EXCLUSIVE]
      Read-only. Reports which jurisdictions would become governed, whether
      each has a RULED policy, therefore whether any cart would start failing,
      and — if a rate and mode are given — how many live prices would make
      ubid-ledger throw MoneyPrecisionError at that rate. Applies nothing.

  bun run ops/tax/activate.ts plan  <ruling flags>
      Prints the combined ONE-TRANSACTION SQL: the three withheld migrations
      with their own BEGIN/COMMIT stripped, then the ruling, then one COMMIT.
      Read it. Pipe it to psql if you would rather run it yourself.

  bun run ops/tax/activate.ts apply <ruling flags> --yes
      Runs exactly that text, as one transaction.

Ruling flags — ALL REQUIRED, none defaulted:
  --jurisdiction <XX>        ISO-3166 alpha-2, e.g. PH
  --scope <SCOPE>            STANDARD | ZERO_RATED | EXEMPT
  --rate-bps <n>             integer BASIS POINTS. 12% is 1200. Not a percent.
  --mode <MODE>              INCLUSIVE | EXCLUSIVE
  --taxpayer <WHO>           MARKETPLACE | SELLER
  --registration <STATE>     VAT_REGISTERED | NON_VAT | NOT_REGISTERED
  --tin <tin>
  --ruling-ref <ref>         the authority the rate is taken from
  --ruled-by <who>
  --tax-rate-id <id>         id for the upstream tax_rate row
  --tax-rate-code <code>
  --tax-rate-name <name>

Options
  --ruling-only       skip the DDL; rule a scope on a database where the three
                      migrations are already applied
  --sample-limit <n>  prices to survey per source in the precision check (200)
  --migrations <dir>  override the migrations directory
  --json              emit the pre-flight report as JSON
  --yes               required by apply; there is no interactive confirmation
  --help

⛔ THESE COMMANDS DO NOT KNOW WHAT THE RATE IS. The rate, the pricing mode, the
TIN, the registration status and the exempt treatment are the owner's rulings.
Nothing in this tool, in apps/api/src/lib/ubid-tax or in
ops/migrations/${ACTIVATION_MIGRATION} supplies one.

Exit codes
  0   nothing would break / the activation committed
  1   applying as-is would refuse carts, or the activation was refused
  3   the database could not be read — this is NOT a pass
  64  the ruling parameters were incomplete`

/**
 * The database the API runs against. Checking a different one would make a
 * clean pre-flight meaningless, so the resolution order mirrors the schema
 * guard's exactly.
 */
export function databaseUrlFrom(envFile: string): string | null {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL
  if (!fs.existsSync(envFile)) return null
  for (const line of fs.readFileSync(envFile, "utf8").split("\n")) {
    const match = /^\s*DATABASE_URL\s*=\s*(.*)$/.exec(line)
    if (match) return match[1].trim().replace(/^["']|["']$/g, "")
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

/**
 * The library speaks `knex.raw(sql, { name: value })`; `pg` speaks positional
 * parameters. One adapter, in one place, rather than two dialects of the same
 * query scattered through the module.
 */
const runnerFor = (client: pg.Client): SqlRunner => ({
  raw: async (sql: string, binds: Record<string, unknown> = {}) => {
    const names: string[] = []
    const text = sql.replace(/(?<!:):(\w+)/g, (_m, name: string) => {
      names.push(name)
      return `$${names.length}`
    })
    const result = await client.query(
      text,
      names.map((name) => binds[name])
    )
    return { rows: result.rows as Record<string, unknown>[] }
  },
})

const readMigration = (dir: string, file: string): string | null => {
  const full = path.join(dir, file)
  return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null
}

async function runPreflight(
  client: pg.Client,
  argv: Argv,
  migrationsDir: string
): Promise<number> {
  const rateBps = argv.rateBps === null ? null : Number(argv.rateBps)
  if (argv.rateBps !== null && !Number.isSafeInteger(rateBps)) {
    process.stderr.write(
      `--rate-bps must be an integer number of basis points (12% is 1200), received '${argv.rateBps}'.\n`
    )
    return EXIT.BAD_USAGE
  }

  const mode = argv.mode ? (argv.mode.toUpperCase() as PricingMode) : null
  if (mode !== null && mode !== "INCLUSIVE" && mode !== "EXCLUSIVE") {
    process.stderr.write(`--mode must be INCLUSIVE or EXCLUSIVE, received '${argv.mode}'.\n`)
    return EXIT.BAD_USAGE
  }

  const report = await preflight(runnerFor(client), {
    rate_bps: rateBps,
    pricing_mode: mode,
    sample_limit: argv.sampleLimit ?? undefined,
    phVatMigrationSql: readMigration(migrationsDir, PH_VAT_MIGRATION),
  })

  process.stdout.write(
    argv.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderPreflight(report)}\n`
  )

  if (report.verdict === "NOT_CHECKED") return EXIT.NOT_CHECKED
  return report.verdict === "OUTAGE_IF_APPLIED" ? EXIT.WOULD_BREAK : EXIT.OK
}

async function runActivate(
  client: pg.Client | null,
  argv: Argv,
  migrationsDir: string
): Promise<number> {
  const parsed = parseRuling(argv.values)
  if ("problems" in parsed) {
    process.stderr.write(
      "Refusing: the ruling is incomplete. Nothing is defaulted — a rate, a pricing mode, a TIN\n" +
        "and a registration status that were not supplied are not values this system will invent.\n\n" +
        parsed.problems.map((p) => `  * ${p}`).join("\n") +
        "\n"
    )
    return EXIT.BAD_USAGE
  }

  const plan = buildActivationPlan({
    migrationsDir,
    ruling: parsed.ruling,
    rulingOnly: argv.rulingOnly,
    by: argv.by,
  })

  if (argv.command === "plan") {
    process.stdout.write(plan.psql)
    return EXIT.OK
  }

  if (!argv.yes) {
    process.stderr.write(
      "Refusing: apply needs --yes.\n\n" +
        `This runs ONE transaction that applies ${plan.migrations.length} migration(s) and rules\n` +
        `${parsed.ruling.jurisdiction}/${parsed.ruling.scope} at ${parsed.ruling.rate_bps} bps ` +
        `${parsed.ruling.pricing_mode}, starting to charge real\n` +
        "money. Run `plan` with the same flags and read the SQL first, and run `preflight` with\n" +
        "the same --rate-bps and --mode to see the ledger precision exposure at that rate.\n"
    )
    return EXIT.BAD_USAGE
  }

  if (!client) return EXIT.NOT_CHECKED

  try {
    // One call, one implicit server-side transaction boundary: the text carries
    // its own BEGIN and COMMIT, and every deferred governance trigger fires on
    // that COMMIT with both halves present. A refusal anywhere rolls all of it
    // back, including the DDL.
    await client.query(plan.sql)
  } catch (error) {
    // The plan carries its own BEGIN, so a failure anywhere in it leaves the
    // session holding an aborted transaction. Ending it explicitly rather than
    // leaving it to the connection teardown is the difference between "rolled
    // back" being a fact and being an assumption about how `pg` closes sockets.
    await client.query("ROLLBACK").catch(() => undefined)
    process.stderr.write(
      "Activation REFUSED and rolled back. Nothing was applied and no jurisdiction was left\n" +
        "governed-and-unruled.\n\n" +
        `  ${error instanceof Error ? error.message : String(error)}\n`
    )
    return EXIT.WOULD_BREAK
  }

  process.stdout.write(
    `Activated ${parsed.ruling.jurisdiction}/${parsed.ruling.scope} at ${parsed.ruling.rate_bps} bps ` +
      `${parsed.ruling.pricing_mode}.\n` +
      `  ruling ref: ${parsed.ruling.ruling_ref}\n` +
      `  ruled by:   ${parsed.ruling.ruled_by}\n` +
      `  tax_rate:   ${parsed.ruling.tax_rate_id}\n` +
      (plan.migrations.length
        ? `  applied in the same transaction: ${plan.migrations.join(", ")}\n`
        : "") +
      "\nRun `bun run ops/schema-guard/check.ts` to confirm the schema, and watch\n" +
      "ubid-ledger for MoneyPrecisionError: a nonzero rate makes toMinor() throw on any order\n" +
      "whose upstream subtotal or tax_total carries sub-centavo digits.\n"
  )
  return EXIT.OK
}

export async function main(args: string[], repoRoot: string): Promise<number> {
  const argv = parseArgv(args)
  if (argv.command === "help") {
    process.stdout.write(`${HELP}\n`)
    return EXIT.OK
  }

  const migrationsDir = argv.migrationsDir ?? path.join(repoRoot, "ops", "migrations")

  for (const file of [...WITHHELD_MIGRATIONS, ACTIVATION_MIGRATION]) {
    if (!fs.existsSync(path.join(migrationsDir, file))) {
      process.stderr.write(`${path.join(migrationsDir, file)} does not exist.\n`)
      return EXIT.BAD_USAGE
    }
  }

  // `plan` reads files and writes to stdout. It must not need a database, so
  // that an operator can review the SQL from anywhere.
  if (argv.command === "plan") return runActivate(null, argv, migrationsDir)

  const client = new pg.Client(connection(repoRoot))
  try {
    await client.connect()
  } catch (error) {
    process.stdout.write(
      "uBid tax pre-flight\nDID NOT CHECK — could not connect to the database.\n" +
        `  reason: ${error instanceof Error ? error.message : String(error)}\n\n` +
        "Treat this exactly as you would a failure: nothing was confirmed and nothing was applied.\n"
    )
    return EXIT.NOT_CHECKED
  }

  try {
    return argv.command === "apply"
      ? await runActivate(client, argv, migrationsDir)
      : await runPreflight(client, argv, migrationsDir)
  } finally {
    await client.end()
  }
}
