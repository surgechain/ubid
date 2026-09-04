/**
 * Canonical shipping units.
 *
 * Everything is an integer: grams and millimetres. The money core learned this
 * the expensive way — a float that survives two unit conversions stops
 * reconciling — and a parcel has the same property with a sharper edge: the
 * courier re-weighs at pickup, so a wrong number becomes a bill.
 */

export class InvalidMeasurement extends Error {
  constructor(field: string, value: unknown, why: string) {
    super(`${field}: ${why} (got ${JSON.stringify(value)})`)
    this.name = "InvalidMeasurement"
  }
}

/**
 * Volumetric divisor in cm³ per kg. 3500 is the common Philippine domestic
 * express convention; it is configurable because it is a carrier's commercial
 * term, not a law of physics, and a hard-coded one would silently misprice
 * the first carrier that disagrees.
 */
export const DEFAULT_VOLUMETRIC_DIVISOR = 3500

/** Accepts only a finite, positive, whole number. Zero is not "missing". */
export function requirePositiveInt(field: string, value: unknown): number {
  if (value === null || value === undefined) {
    throw new InvalidMeasurement(field, value, "is required")
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new InvalidMeasurement(field, value, "must be a finite number")
  }
  if (!Number.isInteger(value)) {
    throw new InvalidMeasurement(field, value, "must be a whole number of base units")
  }
  if (value <= 0) {
    throw new InvalidMeasurement(field, value, "must be greater than zero")
  }
  return value
}

/**
 * Volumetric weight in grams.
 *
 * volumetric_kg = (L_cm × W_cm × H_cm) / divisor, and since a millimetre is a
 * tenth of a centimetre the three tenths cancel against the kg→g thousand,
 * leaving exactly (L_mm × W_mm × H_mm) / divisor grams. Rounded UP, because
 * every carrier rounds a part-unit in its own favour and a quote that rounds
 * down is a quote that fails at pickup.
 */
export function volumetricGrams(
  length_mm: number,
  width_mm: number,
  height_mm: number,
  divisor: number = DEFAULT_VOLUMETRIC_DIVISOR
): number {
  requirePositiveInt("length_mm", length_mm)
  requirePositiveInt("width_mm", width_mm)
  requirePositiveInt("height_mm", height_mm)
  if (!Number.isFinite(divisor) || divisor <= 0) {
    throw new InvalidMeasurement("divisor", divisor, "must be positive")
  }
  return Math.ceil((length_mm * width_mm * height_mm) / divisor)
}

/** What the carrier bills: the greater of actual and volumetric. */
export function chargeableGrams(
  weight_grams: number,
  length_mm: number,
  width_mm: number,
  height_mm: number,
  divisor: number = DEFAULT_VOLUMETRIC_DIVISOR
): number {
  requirePositiveInt("weight_grams", weight_grams)
  return Math.max(weight_grams, volumetricGrams(length_mm, width_mm, height_mm, divisor))
}

/** Grams from a kilogram figure that may arrive as a string or a float. */
export function gramsFromKg(kg: unknown): number {
  const n = typeof kg === "string" ? Number(kg) : kg
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new InvalidMeasurement("weight_kg", kg, "must be a finite number")
  }
  const grams = Math.round(n * 1000)
  return requirePositiveInt("weight_grams", grams)
}

/** Millimetres from a centimetre figure. */
export function mmFromCm(cm: unknown, field = "dimension_cm"): number {
  const n = typeof cm === "string" ? Number(cm) : cm
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new InvalidMeasurement(field, cm, "must be a finite number")
  }
  return requirePositiveInt(field, Math.round(n * 10))
}
