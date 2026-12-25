#!/usr/bin/env bun
/**
 * uBid schema guard entry point.
 *
 *   bun run ops/schema-guard/check.ts
 *
 * Reports which objects declared by ops/migrations/*.sql the configured
 * database has, and which it does not. Exits non-zero when something committed
 * code depends on is absent, naming the migration file to apply.
 *
 * It is a diagnostic. It applies no migration and writes nothing to the
 * database except its own ledger table, and only when asked to with "mark".
 */

import path from "path"
import { fileURLToPath } from "url"

import { main } from "../../apps/api/src/lib/ubid-schema-guard/cli"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "..", "..")

main(process.argv.slice(2), repoRoot)
  .then((code) => {
    process.exitCode = code
  })
  .catch((error: unknown) => {
    process.stderr.write(
      `uBid schema guard crashed, so the database was NOT checked:\n${
        error instanceof Error ? error.stack ?? error.message : String(error)
      }\n`
    )
    process.exitCode = 3
  })
