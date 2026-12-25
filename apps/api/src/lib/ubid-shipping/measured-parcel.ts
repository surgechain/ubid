/**
 * F-30 · The attestation a parcel carries about where its numbers came from.
 *
 * `canPublishForCarrier` and `toParcel` already refuse an unmeasured variant.
 * What they cannot do is stop a caller assembling a `Parcel` literal by hand
 * and handing it straight to a carrier — and that is not hypothetical. The
 * fulfillment provider takes `ubid_parcel` off its context object, `product`
 * carries 50 unsourced seed weights, and a four-field object literal built from
 * those weights is structurally indistinguishable from a measured parcel.
 *
 * So a parcel that a carrier will accept must carry proof that the gate ran,
 * naming which seller's measurements produced it. The proof is a module-private
 * symbol: it cannot be written from outside this file, and it does not survive
 * a spread or a JSON round-trip, so a parcel that has been through a boundary
 * that drops it is treated as unproven rather than assumed intact.
 */

import type { Parcel } from "./types"

/**
 * Deliberately NOT `Symbol.for`. A globally registered symbol can be
 * reconstructed by any caller that knows the string, which would make the
 * attestation a formality rather than a gate.
 */
const MEASURED = Symbol("ubid.shipping.measured_parcel")

export interface ParcelAttestation {
  /**
   * The seller whose stored measurements produced this parcel, when it was
   * built from a seller-scoped read. `null` when it was built directly from
   * measurements that were already in hand — the completeness gate still ran,
   * but no ownership claim is being made.
   */
  seller_id: string | null
  variant_ids: string[]
}

type Attested = Parcel & { [MEASURED]?: ParcelAttestation }

export class UnmeasuredParcel extends Error {
  readonly carrier_id: string
  readonly detail: string
  constructor(carrier_id: string, detail: string) {
    super(
      `${carrier_id} was handed a parcel that has not been through the F-30 ` +
        `measurement gate: ${detail}. Build it with parcelForSellerShipment() ` +
        `or toParcel() — a parcel assembled by hand may carry a weight nobody measured.`
    )
    this.name = "UnmeasuredParcel"
    this.carrier_id = carrier_id
    this.detail = detail
  }
}

export class SellerMeasurementConflict extends Error {
  constructor(expected: string, found: string) {
    super(
      `parcel was measured by seller ${found} but is being shipped for ${expected}. ` +
        `Two sellers ship the same variant in different boxes, so one seller's ` +
        `measurements are never evidence about another's parcel.`
    )
    this.name = "SellerMeasurementConflict"
  }
}

/**
 * Stamp a parcel as measured. Non-enumerable so it never reaches a carrier
 * payload or a database column, and non-configurable so it cannot be rewritten
 * to claim a different seller.
 *
 * ⛔ Not part of this library's public surface: `index.ts` re-exports the
 * attestation's readers and its errors but never this. A stamping function on
 * the barrel would let any importer certify a hand-built literal, which makes
 * the private symbol decorative — the gate would then prove only that somebody
 * called a function, not that measurements were read. `shippability.ts` is the
 * one module that may stamp, because it is the module that applies the gate.
 */
export function attestParcel(parcel: Parcel, attestation: ParcelAttestation): Parcel {
  Object.defineProperty(parcel, MEASURED, {
    value: Object.freeze({
      seller_id: attestation.seller_id,
      variant_ids: Object.freeze([...attestation.variant_ids]),
    }),
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return parcel
}

/**
 * Read a parcel's attestation — from the parcel ITSELF, never from its
 * prototype.
 *
 * 🔑 `parcel[MEASURED]` walks the prototype chain, and that is a forgery:
 * `Object.assign(Object.create(measured), { chargeable_weight_grams: 1 })` is a
 * brand-new object with brand-new numbers that inherits somebody else's proof.
 * The attestation is a claim about THIS object's four integers, so only an own
 * property counts as one.
 */
export function attestationOf(parcel: Parcel | null | undefined): ParcelAttestation | null {
  if (!parcel || typeof parcel !== "object") return null
  if (!Object.prototype.hasOwnProperty.call(parcel, MEASURED)) return null
  return (parcel as Attested)[MEASURED] ?? null
}

/**
 * The fail-closed check every carrier call passes through.
 *
 * An absent attestation is refused as firmly as a wrong one — "we have no
 * record that anyone measured this" is not "it is fine", the same rule
 * `assertOriginUsable` applies to an unchecked origin.
 */
export function assertMeasuredParcel(
  carrier_id: string,
  parcel: Parcel | null | undefined,
  expected_seller_id?: string | null
): void {
  if (!parcel) throw new UnmeasuredParcel(carrier_id, "no parcel at all")
  const attestation = attestationOf(parcel)
  if (!attestation) {
    throw new UnmeasuredParcel(carrier_id, "no measurement attestation")
  }
  if (
    expected_seller_id &&
    attestation.seller_id !== null &&
    attestation.seller_id !== expected_seller_id
  ) {
    throw new SellerMeasurementConflict(expected_seller_id, attestation.seller_id)
  }
}
