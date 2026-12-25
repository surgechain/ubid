#!/usr/bin/env bun
/**
 * uBid honesty audit entry point.
 *
 *   bun run ops/honesty/check.ts
 *   bun run ops/honesty/check.ts --json
 *   bun run ops/honesty/check.ts --static-only
 *
 * Reports where a scarcity figure, timer or discount shown to a buyer cannot be
 * shown to read real data — statically over the engagement surfaces, and live
 * against the database with read-only SELECTs. Exits non-zero and names the
 * file and line to fix.
 *
 * Three outcomes, and keeping them apart is the point: VIOLATION,
 * ACKNOWLEDGED (a person has ruled on a suspicious shape, by digest, with a
 * reason), and COULD NOT CHECK — which never exits 0, because a gate that
 * reports success for something it did not examine is worse than no gate.
 *
 * It is a diagnostic. It writes nothing to the database — not a flag, not a
 * ledger row — and it is not reachable from any request path.
 */

import path from "path"
import { fileURLToPath } from "url"

import { main } from "../../apps/api/src/lib/ubid-honesty/cli"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "..", "..")

main(process.argv.slice(2), repoRoot)
  .then((code) => {
    process.exitCode = code
  })
  .catch((error: unknown) => {
    process.stderr.write(
      `uBid honesty audit crashed, so NOTHING was checked:\n${
        error instanceof Error ? error.stack ?? error.message : String(error)
      }\n`
    )
    process.exitCode = 3
  })
