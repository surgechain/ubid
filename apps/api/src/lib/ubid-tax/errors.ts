/**
 * Every refusal this library makes, typed so that it reaches a buyer.
 *
 * The refusals were correct and invisible. `assertCartTaxGoverned` runs inside
 * the `setTaxLineContext` hook, a workflow step; a step that throws fails the
 * workflow, and the workflow re-throws the original error object
 * (@medusajs/workflows-sdk/dist/helper/workflow-export.js:66 — `throw
 * firstError`). That error then reaches
 * @medusajs/framework/dist/http/middlewares/error-handler.js, which switches on
 * `err.type || err.name`. A plain `Error` matches no case, so the default
 * branch fires and the response body becomes
 *
 *   500 { "type": "unknown_error", "message": "An unknown error occurred." }
 *
 * — the carefully written refusal replaced by nothing, visible only in the
 * server log. For the live Philippines region that is not a cosmetic problem:
 * createCartWorkflow auto-fills `shipping_address.country_code` from a
 * single-country region (create-carts.js:39) and then runs
 * updateTaxLinesWorkflow, so until STANDARD is ACTIVE *every* PH cart creation
 * raises here. An opaque 500 on cart creation is the whole country down with no
 * legible reason anywhere a buyer or an on-call operator can see it.
 *
 * So every refusal extends `MedusaError` with type NOT_ALLOWED, which the error
 * handler maps to **400** and whose `message` and `code` it passes through
 * verbatim. NOT_ALLOWED rather than INVALID_DATA because nothing about the
 * request is malformed: the request is refused, and what has to change is a
 * ruling on this end, not a field on the buyer's end.
 *
 * `code` carries the machine-readable `reason_code`, so the JSON body names
 * which refusal fired (`TAX_POLICY_UNRULED`, `RATE_NOT_THE_RULED_ONE`, …) and
 * an alert can route on it without parsing prose.
 *
 * Note what this does NOT do: it does not soften a single refusal. A 400 still
 * fails the workflow, still writes no tax line, and still blocks the cart. The
 * only thing that changes is that the reason survives the trip to the client.
 * Applying ops/migrations/2026-12-25-ubid-ph-vat.sql plus the governance
 * migrations still takes PH carts out of service until STANDARD is ACTIVE —
 * they must be applied inside the activation window, not ahead of it.
 */

import { MedusaError } from "@medusajs/framework/utils"

/**
 * The base of every refusal in this library.
 *
 * Subclasses exist so callers and tests can discriminate on the specific
 * refusal; they all answer `true` to `MedusaError.isMedusaError` and all carry
 * `type === "not_allowed"`, which is what decides the HTTP status.
 */
export class TaxRefusal extends MedusaError {
  /** Machine-readable name for this refusal, also surfaced as `code`. */
  readonly reason_code: string

  constructor(name: string, reasonCode: string, message: string) {
    super(MedusaError.Types.NOT_ALLOWED, message, reasonCode)
    this.name = name
    this.reason_code = reasonCode
  }
}

/**
 * The status the HTTP layer will answer with for any `TaxRefusal`.
 *
 * Asserted by the tests rather than assumed: the mapping lives in upstream's
 * error handler, and a refusal that silently reverts to 500 is exactly the
 * defect this file was written to fix.
 */
export const TAX_REFUSAL_HTTP_STATUS = 400

/** The `type` every refusal carries, i.e. what the 400 is keyed on. */
export const TAX_REFUSAL_ERROR_TYPE = MedusaError.Types.NOT_ALLOWED
