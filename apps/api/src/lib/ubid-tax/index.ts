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
