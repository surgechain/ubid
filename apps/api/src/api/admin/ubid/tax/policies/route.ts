import { ContainerRegistrationKeys, MedusaError } from "@medusajs/framework/utils"
import type { Logger } from "@medusajs/framework/types"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import {
  ACTIVATION_MIGRATION,
  ActivationRunbookMissing,
  listPolicies,
  outstandingRulings,
  parseRuling,
  policyRecordExists,
  recordAndActivateRuling,
  resolveMigrationsDir,
  RulingIncomplete,
  TaxRefusal,
} from "../../../../../lib/ubid-tax"
import type { SqlRunner, TransactionalSqlRunner } from "../../../../../lib/ubid-tax"

/**
 * GET  /admin/ubid/tax/policies — the ruling record as it stands.
 * POST /admin/ubid/tax/policies — record a ruling and activate it.
 *
 * ⛔ OPERATOR ONLY. There is no /store twin and there will not be one: this
 * route decides what a buyer is charged.
 *
 * ⛔ IT INVENTS NOTHING. Every ruled value must arrive in the request body, and
 * the validation is apps/api/src/lib/ubid-tax/ruling.ts — the same module the
 * CLI uses, so "incomplete" means the same thing on both surfaces and neither
 * can grow a convenience default the other lacks. There is no default rate, no
 * default pricing mode, no default TIN and no default registration status
 * anywhere in the path. A request missing `rate_bps` is refused by name; it is
 * never read as zero, because a zero rate and a missing rate render identically
 * on an invoice and that equivalence is the entire exposure this lane exists to
 * end. `rate_bps` is integer BASIS POINTS and is never inferred from a
 * percentage.
 *
 * ── Why POST does the ruling half and not the schema half ─────────────────
 *
 * The three tax migrations are WITHHELD on purpose. Applying DDL to a live
 * database from an HTTP request handler is not something this route offers: the
 * operator should see the full SQL text first, which is what
 * `bun run ops/tax/activate.ts plan` prints. What this route removes is the need
 * for psql to record a RULING — the part an owner actually does — on a database
 * where the jurisdiction is already governed. If `ubid_tax_policy` is absent
 * the route refuses and names the CLI, because activating through the CLI is
 * what keeps the schema and the ruling in ONE transaction and therefore keeps
 * the storefront open.
 *
 * ── Atomicity ─────────────────────────────────────────────────────────────
 *
 * The ruling, the upstream tax_rate row and the ACTIVE state are written in one
 * transaction with the governance migrations' deferred constraint triggers
 * checked at its COMMIT. Either all of it lands or none of it does; there is no
 * state in which the policy reads ACTIVE while nothing charges, and none in
 * which a rate charges with no ruling behind it.
 *
 * ── Refusals ──────────────────────────────────────────────────────────────
 *
 * Every refusal is a TaxRefusal — a MedusaError of type NOT_ALLOWED — answered
 * as HTTP 400 with the message and a machine-readable `code` intact. NOT_ALLOWED
 * rather than INVALID_DATA because nothing about the request is malformed when a
 * ruling is incomplete: the request is refused, and what has to change is a
 * decision, not a field.
 */

const migrationsDir = (): string => {
  const dir = resolveMigrationsDir([__dirname, process.cwd()])
  if (!dir) throw new ActivationRunbookMissing()
  return dir
}

const refusalResponse = (res: MedusaResponse, error: unknown): MedusaResponse | null => {
  if (error instanceof TaxRefusal) {
    return res.status(400).json({
      type: MedusaError.Types.NOT_ALLOWED,
      code: error.reason_code,
      message: error.message,
      ...(error instanceof RulingIncomplete ? { problems: error.problems } : {}),
    })
  }
  return null
}

export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  const logger = req.scope.resolve<Logger>(ContainerRegistrationKeys.LOGGER)

  try {
    // to_regclass first, always. The tax migrations are withheld from this
    // database on purpose and a missing table is a fact to report, not an
    // exception to swallow — and not an empty list either, which would read as
    // "no jurisdiction is governed" when the truth is "nothing is recorded yet".
    if (!(await policyRecordExists(knex))) {
      return res.json({
        server_now: new Date().toISOString(),
        policy_record_present: false,
        policies: null,
        message:
          `ubid_tax_policy does not exist on this database. The three tax migrations are ` +
          `WITHHELD on purpose. This is NOT "no jurisdiction is governed with no rulings ` +
          `outstanding" — it is "nothing has been recorded". Apply the schema and a ruling ` +
          `together with \`bun run ops/tax/activate.ts apply\`; see ops/tax/preflight.ts first.`,
      })
    }

    const jurisdictionParam = (req.query ?? {}) as Record<string, unknown>
    const asked =
      typeof jurisdictionParam.jurisdiction === "string"
        ? [jurisdictionParam.jurisdiction.trim().toUpperCase()]
        : null

    const { rows } = await knex.raw(
      `SELECT DISTINCT jurisdiction FROM ubid_tax_policy ORDER BY jurisdiction`
    )
    const jurisdictions = asked ?? rows.map((row) => String(row.jurisdiction))

    const policies = []
    for (const jurisdiction of jurisdictions) {
      for (const policy of await listPolicies(knex, jurisdiction)) {
        policies.push({
          ...policy,
          // Named individually rather than counted: the owner has to make each
          // one, and "policy incomplete" sends them looking for which part.
          outstanding_rulings: outstandingRulings(policy),
        })
      }
    }

    return res.json({
      server_now: new Date().toISOString(),
      policy_record_present: true,
      policies,
    })
  } catch (error) {
    logger.error(
      `[ubid-tax] policy listing failed: ${error instanceof Error ? error.message : String(error)}`
    )
    return res.status(500).json({ message: "The tax policy record could not be read." })
  }
}

export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const knex = req.scope.resolve<TransactionalSqlRunner>(
    ContainerRegistrationKeys.PG_CONNECTION
  )
  const logger = req.scope.resolve<Logger>(ContainerRegistrationKeys.LOGGER)

  const body = (req.body ?? {}) as Record<string, unknown>

  // Validated before anything touches the database, and every problem reported
  // at once: an operator who discovers twelve missing parameters one round-trip
  // at a time starts reaching for psql, which is the surface with the fewest
  // checks of the three.
  const parsed = parseRuling(body)
  if ("problems" in parsed) {
    const refusal = new RulingIncomplete(parsed.problems)
    return res.status(400).json({
      type: MedusaError.Types.NOT_ALLOWED,
      code: refusal.reason_code,
      message: refusal.message,
      problems: parsed.problems,
    })
  }

  try {
    const result = await recordAndActivateRuling(knex, migrationsDir(), parsed.ruling)

    logger.info(
      `[ubid-tax] ${result.jurisdiction}/${result.scope} activated at ${result.rate_bps} bps ` +
        `${result.pricing_mode} by ${parsed.ruling.ruled_by} (ref ${parsed.ruling.ruling_ref}), ` +
        `tax_rate ${result.medusa_tax_rate_id}`
    )

    return res.status(201).json({
      policy: result,
      ruling_ref: parsed.ruling.ruling_ref,
      ruled_by: parsed.ruling.ruled_by,
      // Said on every success, because it is the failure an operator meets
      // twenty minutes later rather than now, and nothing in this lane fixes it.
      warning:
        result.rate_bps > 0
          ? `A nonzero rate is now live. Upstream does not round subtotal or tax_total to the ` +
            `minor unit, and apps/api/src/lib/ubid-ledger/money.ts throws MoneyPrecisionError on ` +
            `any value carrying sub-centavo digits — so ledger allocation will now throw for ` +
            `every order whose line prices produce a fractional centavo at ${result.rate_bps} bps ` +
            `${result.pricing_mode}. Run \`bun run ops/tax/preflight.ts --rate-bps ${result.rate_bps} ` +
            `--mode ${result.pricing_mode}\` to count them. Neither the ledger nor commission is ` +
            `modified by this lane.`
          : null,
    })
  } catch (error) {
    const refused = refusalResponse(res, error)
    if (refused) return refused

    // A constraint or a deferred governance trigger objected at COMMIT. The
    // whole transaction rolled back, so the message is reported rather than
    // hidden behind a generic 500: it names which rule refused and why.
    const message = error instanceof Error ? error.message : String(error)
    logger.error(`[ubid-tax] activation refused: ${message}`)
    return res.status(400).json({
      type: MedusaError.Types.NOT_ALLOWED,
      code: "TAX_ACTIVATION_REFUSED",
      message:
        `The activation was refused and rolled back; nothing changed and no jurisdiction was ` +
        `left governed-and-unruled. The database said: ${message}. ` +
        `The rules it enforces live in ops/migrations/${ACTIVATION_MIGRATION} and the two ` +
        `governance migrations.`,
    })
  }
}
