/**
 * F-30 / F-31 intake — parse, validate, and apply all-or-nothing.
 *
 * 🔑 "All or nothing" is the whole design. Every row is validated before any
 * row is written, and the writes happen in ONE transaction. A partial
 * measurement import is the single unrecoverable outcome: `shippable_state`
 * flips per row, so a half-applied file leaves the gate refusing some parcels
 * and allowing others with nothing on the record to say which rows landed.
 * The same argument applies to origins — a seller with a half-written pickup
 * address is worse than a seller with none, because the second is visibly owed.
 */

import { IntakeRefusal, IntakeRefused } from "./errors"
import {
  MEASUREMENT_COLUMNS,
  validateMeasurementRow,
  type MeasurementRow,
} from "./measurements"
import { ORIGIN_COLUMNS, validateOriginRow, type OriginRow } from "./origins"

/**
 * A deliberately small CSV reader: comma-separated, quoted fields with doubled
 * quotes, CRLF or LF. It does NOT accept a header it does not recognise, so a
 * column renamed upstream is a refusal rather than a silently dropped value —
 * the failure mode that made `soldSince` return a confident zero.
 */
export const parseCsv = (
  text: string,
  expected: readonly string[]
): Record<string, string>[] => {
  const rows: string[][] = []
  let field = ""
  let row: string[] = []
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else quoted = false
      } else field += c
      continue
    }
    if (c === '"') quoted = true
    else if (c === ",") {
      row.push(field)
      field = ""
    } else if (c === "\n") {
      row.push(field)
      rows.push(row)
      row = []
      field = ""
    } else if (c !== "\r") field += c
  }
  if (field !== "" || row.length) {
    row.push(field)
    rows.push(row)
  }
  const nonEmpty = rows.filter((r) => r.some((c) => c.trim() !== ""))
  if (!nonEmpty.length) throw new Error("the file has no rows")

  const header = nonEmpty[0].map((h) => h.trim().toLowerCase())
  const unknown = header.filter((h) => h !== "" && !expected.includes(h))
  if (unknown.length) {
    throw new Error(
      `unrecognised column(s): ${unknown.join(", ")}. Expected only: ${expected.join(", ")}`
    )
  }
  return nonEmpty.slice(1).map((cells) => {
    const rec: Record<string, string> = {}
    header.forEach((h, i) => {
      if (h) rec[h] = cells[i] ?? ""
    })
    return rec
  })
}

type Sql = (text: string, binds?: Record<string, unknown>) => Promise<any[]>

export interface ApplyResult<T> {
  rows: T[]
  written: number
}

/** Validate every row; throw `IntakeRefused` carrying all refusals if any fail. */
const validateAll = <T>(
  recs: readonly Record<string, string>[],
  one: (n: number, r: Record<string, string>) => { row?: T; refusals: IntakeRefusal[] }
): T[] => {
  const out: T[] = []
  const refusals: IntakeRefusal[] = []
  recs.forEach((rec, i) => {
    // +2: one for the header, one because humans count spreadsheet rows from 1.
    const res = one(i + 2, rec)
    if (res.row) out.push(res.row)
    refusals.push(...res.refusals)
  })
  if (refusals.length) throw new IntakeRefused(refusals, recs.length)
  return out
}

export const readMeasurements = (text: string): MeasurementRow[] =>
  validateAll(parseCsv(text, MEASUREMENT_COLUMNS), validateMeasurementRow)

export const readOrigins = (text: string): OriginRow[] =>
  validateAll(parseCsv(text, ORIGIN_COLUMNS), validateOriginRow)

/**
 * Write measurements inside one transaction.
 *
 * `source` is set here to IMPORT_CSV and is NOT taken from the file: a file
 * must not be able to claim a seller authored a measurement. `source_ref`
 * stays null for the same reason — the DDL CHECK only permits `source_ref` to
 * name the row's own seller when source is SELLER, and this is not that.
 */
export const applyMeasurements = async (
  sql: Sql,
  rows: readonly MeasurementRow[]
): Promise<ApplyResult<MeasurementRow>> => {
  if (!rows.length) return { rows: [], written: 0 }

  // Ownership is checked BEFORE the transaction and again in the INSERT.
  // The guard inside the statement must not be the only one: on its own it
  // SKIPS a row the seller does not offer, and a skipped row with a reported
  // write is the quiet half-import this module exists to prevent.
  // Two parallel arrays joined with unnest, NOT a concatenated key: Postgres
  // text may not contain a NUL byte, and any printable separator could in
  // principle appear in an id. unnest cannot collide at all.
  const offered = await sql(
    `SELECT o.seller_id, o.variant_id
       FROM offer o
       JOIN unnest(CAST(:sellers AS text[]), CAST(:variants AS text[])) AS t(s, v)
         ON o.seller_id = t.s AND o.variant_id = t.v
      WHERE o.deleted_at IS NULL`,
    {
      sellers: rows.map((r) => r.seller_id),
      variants: rows.map((r) => r.variant_id),
    }
  )
  const ok = new Set(offered.map((r: any) => JSON.stringify([r.seller_id, r.variant_id])))
  const strangers = rows.filter(
    (r) => !ok.has(JSON.stringify([r.seller_id, r.variant_id]))
  )
  if (strangers.length) {
    throw new IntakeRefused(
      strangers.map(
        (r, i) =>
          new IntakeRefusal(
            i + 2,
            "seller_id",
            r.seller_id,
            `does not offer variant ${r.variant_id} — a seller may only measure a ` +
              `parcel it actually ships`
          )
      ),
      rows.length
    )
  }

  await sql("BEGIN")
  try {
    // These writes share ONE transaction and must be issued in order on the
    // same connection. Promise.all would interleave them across the pool,
    // which is how an "all-or-nothing" import quietly becomes neither.
    for (const r of rows) {
      // eslint-disable-next-line no-await-in-loop
      await sql(
        `INSERT INTO ubid_variant_shipping
           (seller_id, variant_id, weight_grams, length_mm, width_mm, height_mm,
            package_type, shippable_state, source, source_ref, updated_at)
         SELECT :s, :v, :w, :l, :wd, :h, :pt, 'SHIPPABLE', 'IMPORT_CSV', NULL, now()
          WHERE EXISTS (
            SELECT 1 FROM offer o
             WHERE o.seller_id = :s AND o.variant_id = :v AND o.deleted_at IS NULL)
         ON CONFLICT (seller_id, variant_id) DO UPDATE SET
            weight_grams = excluded.weight_grams,
            length_mm    = excluded.length_mm,
            width_mm     = excluded.width_mm,
            height_mm    = excluded.height_mm,
            package_type = excluded.package_type,
            shippable_state = 'SHIPPABLE',
            source       = 'IMPORT_CSV',
            source_ref   = NULL,
            updated_at   = now()`,
        {
          s: r.seller_id,
          v: r.variant_id,
          w: r.weight_grams,
          l: r.length_mm,
          wd: r.width_mm,
          h: r.height_mm,
          pt: r.package_type,
        }
      )
    }
    await sql("COMMIT")
  } catch (e) {
    await sql("ROLLBACK")
    throw e
  }
  return { rows: [...rows], written: rows.length }
}
