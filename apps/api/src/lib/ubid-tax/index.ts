/**
 * uBid Philippine VAT.
 *
 * The mechanism for charging VAT, with every policy decision left to the
 * owner and the system refusing to compute anything until those decisions are
 * recorded. See ops/migrations/2026-12-25-ubid-ph-vat.sql for the ruling
 * record and the facts that motivated it.
 *
 * This module computes tax lines for nobody: upstream @medusajs/tax 2.18.0 and
 * its system provider remain the only thing that writes cart and order tax
 * lines. What lives here is the configuration this marketplace never had, the
 * refusals upstream does not make, and the invariants that tie a rate to the
 * frozen ledger and commission base.
 */

export * from "./types"
export * from "./vat"
export * from "./policy"
export * from "./resolve"
export * from "./invariants"
export * from "./quote"
