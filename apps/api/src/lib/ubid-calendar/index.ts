/**
 * Phase 4 · the flash-deal calendar, "notify me when it starts", and the
 * seller's own conversion view.
 *
 * ⛔ Nothing exported from this lane sends a message. `claimDueDealStarts`
 * decides and records; delivery belongs to a caller outside this file scope,
 * through F-18's notification module, exactly as `ubid-alerts/send.ts` does.
 */

export * from "./types"
export * from "./calendar"
export * from "./repo"
export * from "./notify"
export * from "./conversion"
