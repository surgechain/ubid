/**
 * F-30 · Shippability.
 *
 * At audit, 307 of 307 variants had no weight and no dimensions. The fix is
 * NOT to invent numbers so a rate call succeeds — an invented weight produces
 * a quote the carrier will not honour, and the difference lands on whoever is
 * standing closest when the courier re-weighs. The fix is to make the missing
 * data VISIBLE and to refuse to ship what has not been measured.
 */

import {
  attestParcel, attestationOf, SellerMeasurementConflict, UnmeasuredParcel,
} from "./measured-parcel"
import type {
  DimensionSource, Parcel, ShippableState, VariantShipping,
} from "./types"
import { chargeableGrams, requirePositiveInt } from "./units"

export class NotShippable extends Error {
  readonly missing: string[]
  constructor(variant_id: string, missing: string[], state: ShippableState) {
    super(
      `variant ${variant_id} is not shippable (state=${state}); ` +
        `missing: ${missing.join(", ") || "none"}`
    )
    this.name = "NotShippable"
    this.missing = missing
  }
}

const MEASUREMENTS = ["weight_grams", "length_mm", "width_mm", "height_mm"] as const

/** Which measurements are absent. Zero counts as absent-and-wrong, not present. */
export function missingMeasurements(v: Partial<VariantShipping>): string[] {
  return MEASUREMENTS.filter((k) => {
    const value = v[k]
    return value === null || value === undefined || !(typeof value === "number") ||
      !Number.isFinite(value) || value <= 0
  })
}

/**
 * The state a variant is ENTITLED to, from its data alone.
 *
 * DIGITAL and NOT_SHIPPABLE are deliberate declarations and are preserved —
 * a digital product is not "incomplete", and demanding dimensions for one
 * would push sellers to type a fake number, which is the failure this whole
 * card exists to prevent.
 */
export function deriveShippableState(v: Partial<VariantShipping>): ShippableState {
  if (v.shippable_state === "DIGITAL" || v.shippable_state === "NOT_SHIPPABLE") {
    return v.shippable_state
  }
  if (missingMeasurements(v).length > 0) return "INCOMPLETE"
  if (!v.source || v.source === "UNSET") return "INCOMPLETE"
  return "SHIPPABLE"
}

/**
 * The publish gate. A variant may not be offered on a carrier-rated shipping
 * option unless it is genuinely shippable.
 *
 * Returns a reason rather than a bare boolean: a seller who is told "not
 * shippable" and not told which field is missing will guess, and a guessed
 * weight is the defect.
 */
export function canPublishForCarrier(
  v: Partial<VariantShipping> & { variant_id: string }
): { ok: boolean; reason?: string; missing: string[] } {
  const state = deriveShippableState(v)
  const missing = missingMeasurements(v)
  if (state === "DIGITAL") {
    return { ok: false, missing: [], reason: "digital products are not carrier-shipped" }
  }
  if (state === "NOT_SHIPPABLE") {
    return { ok: false, missing, reason: "explicitly marked not shippable" }
  }
  if (state === "INCOMPLETE") {
    const why = missing.length > 0
      ? `missing or non-positive: ${missing.join(", ")}`
      : "dimension source is UNSET — no one has stated where these numbers came from"
    return { ok: false, missing, reason: why }
  }
  return { ok: true, missing: [] }
}

/** Build the parcel a carrier will rate. Refuses rather than substituting. */
export function toParcel(
  v: Partial<VariantShipping> & { variant_id: string },
  divisor?: number
): Parcel {
  const gate = canPublishForCarrier(v)
  if (!gate.ok) {
    throw new NotShippable(v.variant_id, gate.missing, deriveShippableState(v))
  }
  const weight_grams = requirePositiveInt("weight_grams", v.weight_grams)
  const length_mm = requirePositiveInt("length_mm", v.length_mm)
  const width_mm = requirePositiveInt("width_mm", v.width_mm)
  const height_mm = requirePositiveInt("height_mm", v.height_mm)
  // Stamped, not merely returned: downstream a carrier is handed a bare
  // `Parcel`, and without the stamp a hand-built literal carrying one of the
  // 50 unsourced seed weights is indistinguishable from this.
  return attestParcel(
    {
      weight_grams, length_mm, width_mm, height_mm,
      chargeable_weight_grams: chargeableGrams(
        weight_grams, length_mm, width_mm, height_mm, divisor
      ),
    },
    { seller_id: v.seller_id ?? null, variant_ids: [v.variant_id] }
  )
}

/**
 * Combine several items into one parcel per seller shipment.
 *
 * Weight adds. Dimensions do not: stacking is a packing problem no marketplace
 * can solve from a variant table, so the honest approximation is the largest
 * footprint with the heights summed — it over-estimates rather than under-,
 * and over-estimating costs a few pesos while under-estimating costs a failed
 * pickup.
 */
export function combineParcels(parcels: Parcel[], divisor?: number): Parcel {
  if (parcels.length === 0) {
    throw new Error("cannot build a parcel from zero items")
  }

  // Combining is not a laundering step. An unattested parcel mixed into a
  // shipment would otherwise come out the far side attested, and a seller's
  // measurements are never evidence about another seller's box.
  const variant_ids: string[] = []
  let seller_id: string | null = null
  for (const p of parcels) {
    const a = attestationOf(p)
    if (!a) {
      throw new UnmeasuredParcel("combineParcels", "an item has no measurement attestation")
    }
    variant_ids.push(...a.variant_ids)
    if (a.seller_id === null) continue
    if (seller_id !== null && seller_id !== a.seller_id) {
      throw new SellerMeasurementConflict(seller_id, a.seller_id)
    }
    seller_id = a.seller_id
  }

  const weight_grams = parcels.reduce((s, p) => s + p.weight_grams, 0)
  const length_mm = Math.max(...parcels.map((p) => p.length_mm))
  const width_mm = Math.max(...parcels.map((p) => p.width_mm))
  const height_mm = parcels.reduce((s, p) => s + p.height_mm, 0)
  return attestParcel(
    {
      weight_grams, length_mm, width_mm, height_mm,
      chargeable_weight_grams: chargeableGrams(
        weight_grams, length_mm, width_mm, height_mm, divisor
      ),
    },
    { seller_id, variant_ids }
  )
}

/**
 * Map an imported product's shipping attributes.
 *
 * Shopify gives grams directly and does not carry dimensions on the variant,
 * The seller is required: a Shopify connector syncs ONE seller's store, and a
 * measurement with no owner is the state the seller-isolation defect wrote.
 *
 * so an import can produce a weight and still be INCOMPLETE. That is the
 * correct outcome and it must not be rounded up to SHIPPABLE: a weight without
 * dimensions cannot produce a volumetric figure, and for a light bulky parcel
 * — which is most footwear — volumetric is the number that bills.
 */
export function fromShopifyVariant(
  seller_id: string,
  variant_id: string,
  src: { grams?: unknown; weight?: unknown; weight_unit?: unknown; requires_shipping?: unknown },
  source_ref?: string
): VariantShipping {
  const base: VariantShipping = {
    seller_id,
    variant_id,
    weight_grams: null, length_mm: null, width_mm: null, height_mm: null,
    package_type: "BOX",
    shippable_state: "INCOMPLETE",
    source: "IMPORT_SHOPIFY" as DimensionSource,
    source_ref: source_ref ?? null,
  }

  if (src.requires_shipping === false) {
    return { ...base, shippable_state: "DIGITAL" }
  }

  let grams: number | null = null
  if (typeof src.grams === "number" && Number.isFinite(src.grams) && src.grams > 0) {
    grams = Math.round(src.grams)
  } else if (src.weight !== undefined && src.weight !== null) {
    const w = typeof src.weight === "string" ? Number(src.weight) : src.weight
    if (typeof w === "number" && Number.isFinite(w) && w > 0) {
      const unit = String(src.weight_unit ?? "kg").toLowerCase()
      const factor = unit === "g" ? 1 : unit === "kg" ? 1000
        : unit === "lb" ? 453.59237 : unit === "oz" ? 28.349523125 : null
      // An unrecognised unit is dropped, not guessed. A pound read as a
      // kilogram is a 2.2x error that looks entirely plausible in a table.
      if (factor !== null) grams = Math.round(w * factor)
    }
  }

  const weight_grams = grams && grams > 0 ? grams : null
  return { ...base, weight_grams, shippable_state: deriveShippableState({ ...base, weight_grams }) }
}

/** A summary for the seller: what is blocking their catalogue from shipping. */
export function shippabilityReport(rows: Array<Partial<VariantShipping>>): {
  total: number; shippable: number; incomplete: number; digital: number
  not_shippable: number; missing_counts: Record<string, number>
} {
  const missing_counts: Record<string, number> = {}
  let shippable = 0, incomplete = 0, digital = 0, not_shippable = 0
  for (const r of rows) {
    const state = deriveShippableState(r)
    if (state === "SHIPPABLE") shippable++
    else if (state === "DIGITAL") digital++
    else if (state === "NOT_SHIPPABLE") not_shippable++
    else {
      incomplete++
      for (const m of missingMeasurements(r)) {
        missing_counts[m] = (missing_counts[m] ?? 0) + 1
      }
    }
  }
  return { total: rows.length, shippable, incomplete, digital, not_shippable, missing_counts }
}
