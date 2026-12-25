/**
 * F-30 intake — variant measurements from a CSV the owner supplies.
 *
 * 🔑 This module NEVER invents a measurement. There is no default weight, no
 * assumed box, no "reasonable" dimension. A missing field is a refusal, because
 * the whole reason F-30 is a blocker is that nobody knows what these parcels
 * weigh, and a plausible guess is indistinguishable from a measurement once it
 * is in the table.
 *
 * 🔑 Zero is refused, not accepted. The live columns are NULL, not 0 — a point
 * that has already produced one wrong plan, because a backfill written against
 * `weight = 0` matches nothing. Treating a supplied 0 as "very light" would
 * reintroduce exactly the ambiguity the NULLs avoid.
 *
 * 🔑 The grain is (seller, variant), not variant. 193 of 250 live variants are
 * offered by 2-5 sellers, and the parcel a carrier rates is the one THAT seller
 * packs.
 */

import type { PackageType } from "../ubid-shipping/types"
import { IntakeRefusal } from "./errors"

const PACKAGE_TYPES: readonly PackageType[] = [
  "BOX",
  "POLYBAG",
  "ENVELOPE",
  "TUBE",
  "PALLET",
]

export interface MeasurementRow {
  seller_id: string
  variant_id: string
  weight_grams: number
  length_mm: number
  width_mm: number
  height_mm: number
  package_type: PackageType
}

export const MEASUREMENT_COLUMNS = [
  "seller_id",
  "variant_id",
  "weight_grams",
  "length_mm",
  "width_mm",
  "height_mm",
  "package_type",
] as const

/**
 * A positive integer, or a refusal that says which of the three ways it failed.
 * Distinguishing them matters: "0" is a different mistake from "1.5" and from
 * "heavy", and the owner fixes each differently.
 */
const positiveInt = (
  rowNo: number,
  column: string,
  raw: string
): number | IntakeRefusal => {
  const v = (raw ?? "").trim()
  if (v === "") {
    return new IntakeRefusal(
      rowNo,
      column,
      v,
      "required — supply the measured value; this intake will not guess one"
    )
  }
  if (!/^\d+$/.test(v)) {
    return new IntakeRefusal(
      rowNo,
      column,
      v,
      "must be a whole number (grams for weight, millimetres for dimensions)"
    )
  }
  const n = Number(v)
  if (n <= 0) {
    return new IntakeRefusal(
      rowNo,
      column,
      v,
      "must be greater than zero — zero is refused by the database, and a parcel " +
        "that weighs or measures nothing is a missing measurement, not a light one"
    )
  }
  return n
}

/**
 * Validate one parsed CSV record. Returns every refusal the row earns, not just
 * the first: an owner fixing a spreadsheet wants all of a row's problems at
 * once, not one per run.
 */
export const validateMeasurementRow = (
  rowNo: number,
  rec: Record<string, string>
): { row?: MeasurementRow; refusals: IntakeRefusal[] } => {
  const refusals: IntakeRefusal[] = []

  const seller_id = (rec.seller_id ?? "").trim()
  if (!seller_id) {
    refusals.push(
      new IntakeRefusal(rowNo, "seller_id", seller_id, "required — the measurement belongs to a seller, not to the catalogue")
    )
  }
  const variant_id = (rec.variant_id ?? "").trim()
  if (!variant_id) {
    refusals.push(new IntakeRefusal(rowNo, "variant_id", variant_id, "required"))
  }

  const nums: Record<string, number> = {}
  for (const col of ["weight_grams", "length_mm", "width_mm", "height_mm"]) {
    const r = positiveInt(rowNo, col, rec[col] ?? "")
    if (r instanceof IntakeRefusal) refusals.push(r)
    else nums[col] = r
  }

  const ptRaw = (rec.package_type ?? "").trim().toUpperCase()
  const package_type = (ptRaw === "" ? "BOX" : ptRaw) as PackageType
  if (!PACKAGE_TYPES.includes(package_type)) {
    refusals.push(
      new IntakeRefusal(
        rowNo,
        "package_type",
        ptRaw,
        `must be one of ${PACKAGE_TYPES.join(", ")} (leave blank for BOX)`
      )
    )
  }

  if (refusals.length) return { refusals }
  return {
    row: {
      seller_id,
      variant_id,
      weight_grams: nums.weight_grams,
      length_mm: nums.length_mm,
      width_mm: nums.width_mm,
      height_mm: nums.height_mm,
      package_type,
    },
    refusals: [],
  }
}

export interface MeasurementPlan {
  rows: MeasurementRow[]
  /** (seller, variant) pairs already carrying a measurement. */
  would_overwrite: { seller_id: string; variant_id: string; existing_source: string }[]
  /** Rows whose seller does not actually offer that variant. */
  not_offered: { seller_id: string; variant_id: string }[]
}

type Sql = (text: string, binds?: Record<string, unknown>) => Promise<any[]>

/**
 * Build a plan without writing anything.
 *
 * 🔑 The two cross-checks are the point. `not_offered` closes the same hole
 * F-39 closed on the live route — a file must not be able to measure a parcel
 * for a seller who does not sell it. `would_overwrite` exists because the 50
 * seeded products already carry a weight (1200g x40, 400g x10) that no source
 * stands behind; silently replacing it would destroy the only evidence that it
 * was never sourced, and silently keeping it would let unsourced data satisfy
 * the gate.
 */
export const planMeasurements = async (
  sql: Sql,
  rows: readonly MeasurementRow[]
): Promise<MeasurementPlan> => {
  // unnest over two parallel arrays, never a concatenated key: Postgres text
  // may not contain a NUL byte, and a printable separator could appear in an id.
  const binds = {
    sellers: rows.map((r) => r.seller_id),
    variants: rows.map((r) => r.variant_id),
  }
  const key = (s: string, v: string): string => JSON.stringify([s, v])

  const offered = await sql(
    `SELECT o.seller_id, o.variant_id
       FROM offer o
       JOIN unnest(CAST(:sellers AS text[]), CAST(:variants AS text[])) AS t(s, v)
         ON o.seller_id = t.s AND o.variant_id = t.v
      WHERE o.deleted_at IS NULL`,
    binds
  )
  const offeredSet = new Set(offered.map((r: any) => key(r.seller_id, r.variant_id)))

  const existing = await sql(
    `SELECT vs.seller_id, vs.variant_id, vs.source
       FROM ubid_variant_shipping vs
       JOIN unnest(CAST(:sellers AS text[]), CAST(:variants AS text[])) AS t(s, v)
         ON vs.seller_id = t.s AND vs.variant_id = t.v
      WHERE vs.weight_grams IS NOT NULL`,
    binds
  )
  const existingMap = new Map(
    existing.map((r: any) => [key(r.seller_id, r.variant_id), r.source])
  )

  const not_offered: MeasurementPlan["not_offered"] = []
  const would_overwrite: MeasurementPlan["would_overwrite"] = []
  for (const r of rows) {
    const k = key(r.seller_id, r.variant_id)
    if (!offeredSet.has(k)) {
      not_offered.push({ seller_id: r.seller_id, variant_id: r.variant_id })
    }
    const src = existingMap.get(k)
    if (src !== undefined) {
      would_overwrite.push({
        seller_id: r.seller_id,
        variant_id: r.variant_id,
        existing_source: String(src),
      })
    }
  }
  return { rows: [...rows], would_overwrite, not_offered }
}
