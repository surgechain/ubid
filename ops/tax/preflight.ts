#!/usr/bin/env bun
/**
 * uBid tax activation pre-flight.
 *
 *   bun run ops/tax/preflight.ts
 *   bun run ops/tax/preflight.ts --rate-bps <n> --mode INCLUSIVE|EXCLUSIVE
 *
 * Answers the question an operator has before running the three withheld tax
 * migrations: WHO GOES DOWN. It reports which jurisdictions those migrations
 * would opt into uBid tax governance, whether each already carries a RULED
 * policy, how many carts and orders are standing in each, and therefore whether
 * any cart would start being refused the moment the migrations COMMIT.
 *
 * Given a rate and a pricing mode it also counts how many live prices in this
 * database would make the frozen ledger throw MoneyPrecisionError at that rate
 * — the other reason not to switch VAT on blind. It supplies no rate of its
 * own: with none passed it reports NOT ASSESSED and says why.
 *
 * It is a diagnostic. It reads, and applies nothing — not a migration, not a
 * ruling, not a tax_rate. Exit 1 means applying as-is would refuse carts; exit 3
 * means it could not read the database, which is NOT a pass.
 */

import path from "path"
import { fileURLToPath } from "url"

import { main } from "../../apps/api/src/lib/ubid-tax/cli"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "..", "..")

main(process.argv.slice(2), repoRoot)
  .then((code) => {
    process.exitCode = code
  })
  .catch((error: unknown) => {
    process.stderr.write(
      `uBid tax pre-flight crashed, so NOTHING was checked and nothing was applied:\n${
        error instanceof Error ? (error.stack ?? error.message) : String(error)
      }\n`
    )
    process.exitCode = 3
  })
