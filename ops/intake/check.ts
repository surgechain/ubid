/**
 * F-30 / F-31 — what data is still owed, and by whom.  Read-only.
 *
 *   bun run ops/intake/check.ts
 *
 * Exit 0 nothing owed · 1 data owed (the normal state today) · 2 could not run.
 *
 * A thin wrapper, like the other uBid gates: the logic lives in
 * apps/api/src/lib/ubid-intake/cli.ts, where `pg` resolves.
 */
import { main } from "../../apps/api/src/lib/ubid-intake/cli"

main().then(
  (code: number) => process.exit(code),
  (e: unknown) => {
    console.error("could not run:", e instanceof Error ? e.message : e)
    process.exit(2)
  }
)
