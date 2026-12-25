/**
 * uBid Phase 4 · group buy / team purchase.
 *
 * ⛔ The design rule, in one paragraph: the window is a stored `ends_at` that
 * nothing can move, the headcount is `count(*)` over real join rows with no
 * padding or floor anywhere, closing is decided by the database clock against
 * that stored window, and a team that fails says so and records what it owes
 * every member. Every one of those is enforced in DDL as well as here, because
 * a rule that lives only in application code is a rule the next code path
 * forgets.
 *
 * 💰 Money: see `obligations.ts` for the full reasoning. Short version —
 * payments are parked, nothing is captured, no ledger row is written, and
 * `dischargeObligation` refuses rather than faking a refund.
 */

export * from "./types"
export * from "./errors"
export * from "./tiers"
export * from "./teams"
export * from "./join"
export * from "./close"
export * from "./obligations"
