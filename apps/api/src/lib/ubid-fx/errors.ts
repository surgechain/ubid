/**
 * Refusals, as errors that survive the HTTP layer intact.
 *
 * MedusaError of type NOT_ALLOWED is answered as 400 with the message kept,
 * the same convention ubid-tax uses; a bare Error becomes
 * `500 "An unknown error occurred."` and the refusal is lost. Nothing in this
 * library is wired into a cart today (owner ruling: the gate must not take the
 * dev storefront down), but the refusals are raised where a future caller
 * would hit them.
 */

import { MedusaError } from "@medusajs/framework/utils"

export const FX_GATE_REF = "F-38 / ADR-004 ruling 8"

export class FxProvenanceRejected extends MedusaError {
  constructor(detail: string) {
    super(
      MedusaError.Types.NOT_ALLOWED,
      `PHP price provenance refused by the ${FX_GATE_REF} gate: ${detail}`
    )
    this.name = "FxProvenanceRejected"
  }
}

export class FxGateNotChecked extends MedusaError {
  constructor(detail: string) {
    super(
      MedusaError.Types.NOT_ALLOWED,
      `The ${FX_GATE_REF} launch gate could not be checked, which is NOT a pass: ${detail}`
    )
    this.name = "FxGateNotChecked"
  }
}
