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
 * ./cart.ts is what gives the rest of it force: it is called from the
 * setTaxLineContext hook of updateTaxLinesWorkflow and upsertTaxLinesWorkflow,
 * immediately before getItemTaxLinesStep, so a governed jurisdiction with no
 * ACTIVE ruling fails checkout instead of invoicing ₱0.00 VAT.
 */

export * from "./types"
export * from "./vat"
export * from "./policy"
export * from "./resolve"
export * from "./invariants"
export * from "./quote"
export * from "./cart"
