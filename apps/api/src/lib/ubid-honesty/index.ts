/**
 * uBid honesty audit — the standing gate for this build's one hard design rule.
 *
 * Every scarcity figure, timer and discount a buyer sees reads REAL data. No
 * random numbers, no padding, no floor under a displayed count, no timer that
 * restarts, and no discount percentage the substantiated-discount guard did not
 * produce. The rule used to live in comments, unit specs and review memory.
 * This makes it exit non-zero.
 *
 * Pieces, because documenting the rule is what failed last time:
 *
 *   ./surfaces.ts     which directories are audited, and — stated as plainly as
 *                     ubid-fx/detect.ts states its own — what a pass does NOT
 *                     prove.
 *   ./rules.ts        the six static shapes, pure over text. Comments and SQL
 *                     strings are stripped first, in both directions: a doc
 *                     comment saying "no Math.random here" must not fail, and
 *                     `COALESCE(sum(q), 0)` inside a query must not either.
 *   ./acknowledged.ts the hand-maintained half: digest-keyed waivers, each with
 *                     the reason it is honest, and the backing every
 *                     ubid_engagement_flag needs before it may be on.
 *   ./live.ts         read-only SELECTs. Peso provenance is DELEGATED to
 *                     ubid-fx; flag backing is checked here.
 *   ./verdict.ts      VIOLATION / ACKNOWLEDGED / COULD NOT CHECK, and why
 *                     "could not check" outranks "violation".
 *
 * ⛔ Nothing here writes, and nothing here is on a request path. It runs where
 * a release is decided: `bun run ops/honesty/check.ts`, beside
 * ops/schema-guard/check.ts and ops/fx/check.ts.
 */

export * from "./types"
export * from "./live-types"
export * from "./surfaces"
export * from "./rules"
export * from "./acknowledged"
export * from "./scan"
export * from "./verdict"
export { render } from "./render"
export { checkFlags, checkFxProvenance, missingObjects, readFlags, runLivePass } from "./live"
export type { SqlRunner, FlagRow, LiveResult } from "./live"
