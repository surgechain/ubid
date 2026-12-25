#!/usr/bin/env bun
/**
 * uBid tax activation — the single deliberate act.
 *
 *   bun run ops/tax/activate.ts plan  <ruling flags>   # print the SQL
 *   bun run ops/tax/activate.ts apply <ruling flags> --yes
 *
 * `plan` prints ONE transaction: the three withheld tax migrations with their
 * own BEGIN/COMMIT stripped, then the ruling from
 * ops/migrations/2026-12-25-ubid-tax-activation.sql with the operator's
 * parameters substituted, then a single COMMIT. `apply` runs exactly that text.
 *
 * Why one transaction. The policy ROW is what opts a jurisdiction into
 * governance, and a live sales region plus createCartWorkflow means every cart
 * in that jurisdiction is refused from the instant the row exists until a
 * ruling is ACTIVE. Applying the schema and ruling it separately is therefore an
 * outage with a length measured in however long the second step takes. Here
 * there is no committed instant between them: the governance migrations' own
 * constraint triggers are DEFERRABLE INITIALLY DEFERRED and fire at the single
 * COMMIT, with both halves present or neither.
 *
 * ⛔ THIS TOOL DOES NOT KNOW WHAT THE RATE IS. Every ruled value is a required
 * flag with no default anywhere in the path: not in this file, not in
 * apps/api/src/lib/ubid-tax, not in the SQL. An incomplete ruling is refused by
 * name, field by field. Run `--help` for the flags, and run
 * `bun run ops/tax/preflight.ts` with the same --rate-bps and --mode first.
 */

import path from "path"
import { fileURLToPath } from "url"

import { main } from "../../apps/api/src/lib/ubid-tax/cli"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "..", "..")

const args = process.argv.slice(2)
const command = args.find((a) => !a.startsWith("-"))

main(command ? args : ["--help", ...args], repoRoot)
  .then((code) => {
    process.exitCode = code
  })
  .catch((error: unknown) => {
    process.stderr.write(
      `uBid tax activation crashed. If it crashed before COMMIT nothing was applied; if the\n` +
        `connection died mid-transaction PostgreSQL rolled it back. Verify with\n` +
        `\`bun run ops/tax/preflight.ts\` before retrying:\n${
          error instanceof Error ? (error.stack ?? error.message) : String(error)
        }\n`
    )
    process.exitCode = 3
  })
