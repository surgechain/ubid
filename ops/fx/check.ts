#!/usr/bin/env bun
/**
 * uBid F-38 peso-price provenance gate.
 *
 *   bun run ops/fx/check.ts
 *
 * Reports which buyer-visible PHP prices trace to a real seller-set price or a
 * recorded FX observation, and which do not. Exits non-zero while any
 * buyer-visible peso price is UNKNOWN or sits in a constant-ratio population
 * no recorded rate explains.
 *
 * It is a gate, not a migration. It applies nothing and writes nothing to the
 * database — not one row, in any table.
 */

import path from "path"
import { fileURLToPath } from "url"

import { main } from "../../apps/api/src/lib/ubid-fx/cli"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "..", "..")

main(process.argv.slice(2), repoRoot)
  .then((code) => {
    process.exitCode = code
  })
  .catch((error: unknown) => {
    process.stderr.write(
      `uBid FX gate crashed, so peso prices were NOT checked:\n${
        error instanceof Error ? error.stack ?? error.message : String(error)
      }\n`
    )
    process.exitCode = 3
  })
