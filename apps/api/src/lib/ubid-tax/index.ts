/**
 * uBid Philippine VAT.
 *
 * The mechanism for charging VAT, with every policy decision left to the
 * owner and the system refusing to compute anything until those decisions are
 * recorded. See ops/migrations/2026-12-25-ubid-ph-vat.sql for the ruling
 * record and the facts that motivated it.
 *
 * Upstream @medusajs/tax 2.18.0 and its system provider remain the only thing
 * that writes cart and order tax lines. What lives here is the configuration
 * this marketplace never had, the refusals upstream does not make, and the
 * invariants that tie a rate to the frozen ledger and commission base.
 *
 * ./cart.ts and ./order.ts are what give the rest of it force: they are called
 * from the setTaxLineContext hook of all THREE workflows that reach
 * getItemTaxLinesStep — updateTaxLinesWorkflow, upsertTaxLinesWorkflow and
 * updateOrderTaxLinesWorkflow — so a governed jurisdiction with no ACTIVE
 * ruling fails checkout, and fails a seller's order edit, instead of invoicing
 * ₱0.00 VAT.
 *
 * ./errors.ts is what makes those refusals legible: every one of them is a
 * MedusaError of type NOT_ALLOWED, which the HTTP layer answers as 400 with the
 * message intact, rather than a bare Error that becomes
 * `500 "An unknown error occurred."`
 *
 * ── Applying this without taking the storefront down ──────────────────────
 *
 * ./ruling.ts, ./activation.ts and ./preflight.ts are the three halves of
 * making that safe, and none of them decides anything:
 *
 *   * ./preflight.ts answers "what breaks if the withheld migrations are
 *     applied right now" — which jurisdictions become governed, whether each
 *     has a RULED policy, how many carts and orders are standing in them, and
 *     how many live prices would make the frozen ledger throw
 *     MoneyPrecisionError at a rate under consideration. It supplies no rate of
 *     its own; with none passed it reports NOT ASSESSED and says why.
 *   * ./ruling.ts is the one definition of "a complete ruling", shared by the
 *     CLI and the admin route so neither can grow a default the other lacks.
 *     It has no defaults at all, and refuses the `__RULE_ME__` sentinel by name.
 *   * ./activation.ts splices the three withheld migrations and the ruling into
 *     ONE transaction, so there is never a committed instant in which a
 *     governed jurisdiction is unruled and every cart in it is refused.
 *
 * The SQL those two emit is read from
 * ops/migrations/2026-12-25-ubid-tax-activation.sql rather than assembled in
 * TypeScript, so the psql path and the programmatic path cannot drift.
 */

export * from "./types"
export * from "./errors"
export * from "./read"
export * from "./vat"
export * from "./policy"
export * from "./resolve"
export * from "./invariants"
export * from "./quote"
export * from "./cart"
export * from "./order"
export * from "./ruling"
export * from "./activation"
export * from "./preflight"
