/**
 * uBid FX provenance — the F-38 launch gate.
 *
 * The ruling (ADR-004 ruling 8; owner 2026-12-25): a PHP price must come from
 * a real seller-set price, or from a recorded FX source carrying a rate and
 * the date it was observed. Never a hardcoded multiplier. Live evidence,
 * re-probed the day this was written: 1,214 live peso prices, of which 1,112
 * are exactly 56.0000x a USD price in the same price set — ONE ratio, zero
 * variance across all 1,112.
 *
 * Three pieces, because documenting the rule is what failed last time:
 *
 *   ./provenance.ts  the record, and the refusals that keep it honest. An
 *                    FX_CONVERTED price with no rate, no source or no
 *                    observed date is refused here and by the DDL.
 *   ./detect.ts      what the live data actually looks like: which peso prices
 *                    have no provenance, and which sit in a constant-ratio
 *                    population no recorded rate explains. The ratio test is
 *                    REUSED from apps/api/src/scripts/ph-supply/pricing.ts.
 *   ./assert.ts      the launch assertion. Fails while any buyer-visible peso
 *                    price is UNKNOWN or multiplier-derived.
 *
 * ⛔ Nothing here is on a request path. 1,112 live prices fail the gate today,
 * so wiring it into a cart would take the dev storefront down; the owner ruled
 * that out. It runs where a launch is decided: `bun run ops/fx/check.ts`.
 *
 * ⛔ Nothing here writes. `price` carries three append-only
 * ubid_price_recorder_* triggers, so a single UPDATE would permanently
 * manufacture the fabricated "was" prices C-12 exists to prevent.
 */

export * from "./types"
export * from "./errors"
export * from "./provenance"
export * from "./sql"
export * from "./detect"
export * from "./assert"
export * from "./render"
