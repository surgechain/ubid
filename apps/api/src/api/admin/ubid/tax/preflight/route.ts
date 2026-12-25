import fs from "fs"
import path from "path"

import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Logger } from "@medusajs/framework/types"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import {
  PH_VAT_MIGRATION,
  preflight,
  renderPreflight,
  resolveMigrationsDir,
} from "../../../../../lib/ubid-tax"
import type { PricingMode, SqlRunner } from "../../../../../lib/ubid-tax"

/**
 * GET /admin/ubid/tax/preflight — what would happen if the withheld tax
 * migrations were applied right now.
 *
 * ⛔ OPERATOR ONLY, AND IT APPLIES NOTHING. Every statement behind it is a
 * read. There is deliberately no POST: a route that applies hand-written SQL on
 * the strength of its own green light is how a half-considered migration reaches
 * production. It names the outage and stops.
 *
 * What it answers, which nothing else could:
 *
 *   * which jurisdictions 2026-12-25-ubid-ph-vat.sql would opt into uBid tax
 *     governance — read out of that file's own seed INSERT, so a jurisdiction
 *     added to it cannot slip in unreported;
 *   * whether each already carries a RULED policy, with every outstanding
 *     ruling named individually;
 *   * whether a live sales region actually puts buyers in that country, and how
 *     many carts and orders are standing there — the size of the outage;
 *   * therefore, per jurisdiction, WOULD CARTS START FAILING, with the reason
 *     code the resulting 400 would carry.
 *
 * ── The precision answer, and why it needs a rate ─────────────────────────
 *
 * `?rate_bps=<n>&pricing_mode=INCLUSIVE|EXCLUSIVE` additionally counts how many
 * live prices in this database would make the FROZEN ledger throw
 * MoneyPrecisionError at that rate: upstream rounds neither `subtotal` nor
 * `tax_total` to the minor unit, and apps/api/src/lib/ubid-ledger/money.ts
 * refuses sub-centavo values by design. That is the other reason not to switch
 * VAT on blind, and it is invisible from the tax tables.
 *
 * ⛔ THE RATE IS A QUERY PARAMETER AND NOTHING ELSE. It is not read from the
 * policy, not defaulted, and not remembered. With none supplied the precision
 * section reports NOT ASSESSED and says why — an honest answer, where assuming
 * a rate to produce a number would make this route the thing that smuggled a
 * default in. Passing one here rules nothing: this route writes nothing at all.
 */

const asInteger = (value: unknown): number | null => {
  if (typeof value !== "string" && typeof value !== "number") return null
  const raw = String(value).trim()
  if (!/^\d+$/.test(raw)) return null
  const n = Number(raw)
  return Number.isSafeInteger(n) ? n : null
}

export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const logger = req.scope.resolve<Logger>(ContainerRegistrationKeys.LOGGER)

  const query = (req.query ?? {}) as Record<string, unknown>

  let rateBps: number | null = null
  if (query.rate_bps !== undefined && query.rate_bps !== "") {
    rateBps = asInteger(query.rate_bps)
    if (rateBps === null || rateBps > 10_000) {
      return res.status(400).json({
        code: "TAX_PREFLIGHT_BAD_RATE",
        message:
          `rate_bps must be a whole number of basis points between 0 and 10000 — 12% is 1200, ` +
          `not 12 and not 0.12. It is only used to count the ledger precision exposure at the ` +
          `rate you are considering; nothing is ruled, written or remembered by this route.`,
      })
    }
  }

  let pricingMode: PricingMode | null = null
  if (typeof query.pricing_mode === "string" && query.pricing_mode.trim() !== "") {
    const upper = query.pricing_mode.trim().toUpperCase()
    if (upper !== "INCLUSIVE" && upper !== "EXCLUSIVE") {
      return res.status(400).json({
        code: "TAX_PREFLIGHT_BAD_MODE",
        message:
          `pricing_mode must be INCLUSIVE or EXCLUSIVE. The two are not presentations of one ` +
          `number — inclusive divides by (1 + rate) and produces a fractional net as well as a ` +
          `fractional tax — so the precision answer differs and neither is assumed.`,
      })
    }
    pricingMode = upper
  }

  try {
    // The list of jurisdictions comes from the withheld migration's own seed
    // INSERT. If the file cannot be located the report says the list is
    // INCOMPLETE rather than empty: "no jurisdiction would be governed" is the
    // single most dangerous thing this response could say wrongly.
    const dir = resolveMigrationsDir([__dirname, process.cwd()])
    const phVatSql =
      dir && fs.existsSync(path.join(dir, PH_VAT_MIGRATION))
        ? fs.readFileSync(path.join(dir, PH_VAT_MIGRATION), "utf8")
        : null

    const report = await preflight(knex, {
      rate_bps: rateBps,
      pricing_mode: pricingMode,
      sample_limit: asInteger(query.sample_limit) ?? undefined,
      phVatMigrationSql: phVatSql,
    })

    return res.json({
      ...report,
      migrations_dir_located: dir !== null,
      ph_vat_migration_read: phVatSql !== null,
      jurisdiction_list_complete: phVatSql !== null,
      // The same report as the CLI prints, so an operator reading a ticket and
      // an operator at a terminal are looking at identical words.
      rendered: renderPreflight(report),
    })
  } catch (error) {
    logger.error(
      `[ubid-tax] preflight failed: ${error instanceof Error ? error.message : String(error)}`
    )
    // Not a partial report. A pre-flight that half-ran must not be read as a
    // pass, for the same reason the schema guard exits 3 rather than 0 when its
    // probe does not complete.
    return res.status(500).json({
      verdict: "NOT_CHECKED",
      message:
        "The pre-flight did not complete, so NOTHING was confirmed. Treat this exactly as you " +
        "would a failure: do not apply the withheld tax migrations on the strength of it.",
    })
  }
}
