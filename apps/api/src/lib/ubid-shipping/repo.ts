/**
 * Persistence for shipping origins and variant measurements.
 *
 * Every function takes an explicit `seller_id` and scopes on it in SQL. That is
 * deliberate: the payments lane found a case where a seller could write a
 * mandate on another seller's listing because the check lived in the caller
 * rather than the query. Here the scoping is in the WHERE clause, so a caller
 * that forgets cannot widen it.
 */

import crypto from "crypto"

import { validateOrigin, normalizeOrigin } from "./origin"
import {
  canPublishForCarrier, deriveShippableState, missingMeasurements,
} from "./shippability"
import type {
  DimensionSource, PackageType, PickupAddressRow, PickupOrigin, Serviceability,
  ShippableState, SqlRunner, VariantShipping,
} from "./types"

export const newAddressId = () => `ubspa_${crypto.randomBytes(12).toString("hex")}`

export class MeasurementRejected extends Error {
  constructor(reason: string) {
    super(`measurement rejected — ${reason}`)
    this.name = "MeasurementRejected"
  }
}

export class OriginRejected extends Error {
  readonly missing: string[]
  constructor(missing: string[], reason?: string) {
    super(`pickup address rejected — ${reason ?? `missing: ${missing.join(", ")}`}`)
    this.name = "OriginRejected"
    this.missing = missing
  }
}

/* ── pickup addresses (F-31) ────────────────────────────────────────────── */

export const listPickupAddresses = async (knex: any, seller_id: string) => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_seller_pickup_address
      WHERE seller_id = :s AND deleted_at IS NULL
      ORDER BY is_default DESC, created_at ASC`,
    { s: seller_id }
  )
  return rows
}

export const createPickupAddress = async (
  knex: any, seller_id: string,
  input: Omit<PickupOrigin, "seller_id"> & { label?: string; is_default?: boolean }
) => {
  const candidate = { ...input, seller_id } as PickupOrigin
  const v = validateOrigin(candidate)
  if (!v.ok) throw new OriginRejected(v.missing, v.reason)
  const o = normalizeOrigin(candidate)

  // A seller's first address becomes their default, because an origin nobody
  // selected is an origin no booking can find.
  const existing = await listPickupAddresses(knex, seller_id)
  const is_default = input.is_default ?? existing.length === 0
  if (is_default && existing.length > 0) {
    await knex.raw(
      `UPDATE ubid_seller_pickup_address SET is_default = false, updated_at = now()
        WHERE seller_id = :s AND deleted_at IS NULL`,
      { s: seller_id }
    )
  }

  const id = newAddressId()
  const { rows } = await knex.raw(
    `INSERT INTO ubid_seller_pickup_address
       (id, seller_id, label, contact_name, contact_phone, country_code, region,
        province, city_municipality, barangay, street_address, postal_code,
        landmark, is_default)
     VALUES (:id, :s, :label, :name, :phone, :cc, :region, :province, :city,
             :brgy, :street, :postal, :landmark, :def)
     RETURNING *`,
    {
      id, s: seller_id, label: input.label ?? null, name: o.contact_name,
      phone: o.contact_phone, cc: o.country_code, region: o.region,
      province: o.province, city: o.city_municipality, brgy: o.barangay,
      street: o.street_address, postal: o.postal_code,
      landmark: o.landmark ?? null, def: is_default,
    }
  )
  return rows[0]
}

/** Scoped update. A row belonging to another seller simply is not found. */
export const updatePickupAddress = async (
  knex: any, seller_id: string, id: string, patch: Partial<PickupOrigin> & { label?: string }
) => {
  const { rows: current } = await knex.raw(
    `SELECT * FROM ubid_seller_pickup_address
      WHERE id = :id AND seller_id = :s AND deleted_at IS NULL`,
    { id, s: seller_id }
  )
  if (!current[0]) return null

  const merged = {
    seller_id,
    contact_name: patch.contact_name ?? current[0].contact_name,
    contact_phone: patch.contact_phone ?? current[0].contact_phone,
    country_code: patch.country_code ?? current[0].country_code,
    region: patch.region ?? current[0].region,
    province: patch.province ?? current[0].province,
    city_municipality: patch.city_municipality ?? current[0].city_municipality,
    barangay: patch.barangay ?? current[0].barangay,
    street_address: patch.street_address ?? current[0].street_address,
    postal_code: patch.postal_code ?? current[0].postal_code,
    landmark: patch.landmark ?? current[0].landmark,
  } as PickupOrigin

  const v = validateOrigin(merged)
  if (!v.ok) throw new OriginRejected(v.missing, v.reason)
  const o = normalizeOrigin(merged)

  const { rows } = await knex.raw(
    `UPDATE ubid_seller_pickup_address
        SET contact_name = :name, contact_phone = :phone, country_code = :cc,
            region = :region, province = :province, city_municipality = :city,
            barangay = :brgy, street_address = :street, postal_code = :postal,
            landmark = :landmark, label = COALESCE(:label, label),
            -- Any edit invalidates a carrier's prior confirmation: the address
            -- that was checked is not the address that is now stored.
            serviceability = 'UNKNOWN', serviceability_reason = 'address edited',
            verified_at = NULL, updated_at = now()
      WHERE id = :id AND seller_id = :s AND deleted_at IS NULL
      RETURNING *`,
    {
      id, s: seller_id, name: o.contact_name, phone: o.contact_phone,
      cc: o.country_code, region: o.region, province: o.province,
      city: o.city_municipality, brgy: o.barangay, street: o.street_address,
      postal: o.postal_code, landmark: o.landmark ?? null, label: patch.label ?? null,
    }
  )
  return rows[0] ?? null
}

export const defaultPickupAddress = async (knex: any, seller_id: string) => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_seller_pickup_address
      WHERE seller_id = :s AND is_default AND deleted_at IS NULL LIMIT 1`,
    { s: seller_id }
  )
  return rows[0] ?? null
}

/** Scoped read. Another seller's address is not found, not forbidden. */
export const pickupAddressById = async (
  knex: SqlRunner, seller_id: string, id: string
): Promise<PickupAddressRow | null> => {
  const { rows } = await knex.raw<PickupAddressRow>(
    `SELECT * FROM ubid_seller_pickup_address
      WHERE id = :id AND seller_id = :s AND deleted_at IS NULL`,
    { id, s: seller_id }
  )
  return rows[0] ?? null
}

/**
 * The origin a booking will actually use, read from the database.
 *
 * 🔑 The serviceability it returns comes from the stored row and from nowhere
 * else. A caller that could supply its own `SERVICEABLE` would walk straight
 * past `assertOriginUsable`, so the gate's input is sourced here rather than
 * accepted as a parameter.
 */
export const originForBooking = async (
  knex: SqlRunner, seller_id: string, address_id?: string | null
): Promise<{
  pickup_address_id: string | null
  origin: PickupOrigin | null
  serviceability: Serviceability | null
  reason: string | null
}> => {
  const row = address_id
    ? await pickupAddressById(knex, seller_id, address_id)
    : ((await knex.raw<PickupAddressRow>(
        `SELECT * FROM ubid_seller_pickup_address
          WHERE seller_id = :s AND is_default AND deleted_at IS NULL LIMIT 1`,
        { s: seller_id }
      )).rows[0] ?? null)

  if (!row) return { pickup_address_id: null, origin: null, serviceability: null, reason: null }
  return {
    pickup_address_id: row.id,
    origin: {
      id: row.id,
      seller_id: row.seller_id,
      contact_name: row.contact_name,
      contact_phone: row.contact_phone,
      country_code: row.country_code,
      region: row.region,
      province: row.province,
      city_municipality: row.city_municipality,
      barangay: row.barangay,
      street_address: row.street_address,
      postal_code: row.postal_code,
      landmark: row.landmark ?? null,
    },
    serviceability: row.serviceability,
    reason: row.serviceability_reason,
  }
}

/* ── variant measurements (F-30) ────────────────────────────────────────── */

export interface VariantShippingInput {
  /** Required. The measurement's owner — see the PK on (seller_id, variant_id). */
  seller_id: string
  variant_id: string
  weight_grams?: number | null
  length_mm?: number | null
  width_mm?: number | null
  height_mm?: number | null
  package_type?: PackageType
  shippable_state?: "NOT_SHIPPABLE" | "DIGITAL"
  source: DimensionSource
  source_ref?: string | null
}

/**
 * Upsert measurements. The state is DERIVED, never accepted from the caller
 * except for the two deliberate declarations (DIGITAL, NOT_SHIPPABLE) — a
 * client that could post `shippable_state: "SHIPPABLE"` would be able to
 * declare an unmeasured product shippable, which is the whole defect.
 */
export const upsertVariantShipping = async (
  knex: any, input: VariantShippingInput
): Promise<VariantShipping & { missing: string[] }> => {
  if (!input.seller_id) {
    // Not a 500 waiting to happen: a measurement with no owner is the exact
    // state the seller-isolation defect wrote, so it is refused in the layer
    // that owns the grain rather than trusted to every caller.
    throw new MeasurementRejected("seller_id is required to record a measurement")
  }
  const candidate: Partial<VariantShipping> = {
    seller_id: input.seller_id,
    variant_id: input.variant_id,
    weight_grams: input.weight_grams ?? null,
    length_mm: input.length_mm ?? null,
    width_mm: input.width_mm ?? null,
    height_mm: input.height_mm ?? null,
    source: input.source,
    shippable_state: input.shippable_state,
  }
  const state = deriveShippableState(candidate)

  const { rows } = await knex.raw(
    `INSERT INTO ubid_variant_shipping
       (seller_id, variant_id, weight_grams, length_mm, width_mm, height_mm,
        package_type, shippable_state, source, source_ref)
     VALUES (:s, :v, :w, :l, :wd, :h, :pkg, :state, :src, :ref)
     ON CONFLICT (seller_id, variant_id) DO UPDATE SET
       weight_grams = EXCLUDED.weight_grams,
       length_mm = EXCLUDED.length_mm,
       width_mm = EXCLUDED.width_mm,
       height_mm = EXCLUDED.height_mm,
       package_type = EXCLUDED.package_type,
       shippable_state = EXCLUDED.shippable_state,
       source = EXCLUDED.source,
       source_ref = EXCLUDED.source_ref,
       updated_at = now()
     RETURNING *`,
    {
      s: input.seller_id,
      v: input.variant_id, w: candidate.weight_grams, l: candidate.length_mm,
      wd: candidate.width_mm, h: candidate.height_mm,
      pkg: input.package_type ?? "BOX", state, src: input.source,
      ref: input.source_ref ?? null,
    }
  )
  return { ...rows[0], missing: missingMeasurements(candidate) }
}

/**
 * 🔒 Does this seller actually offer these variants?
 *
 * The authorization check lives here, in SQL, for the reason this file's header
 * already gives: a check in the caller is a check the next caller forgets. It
 * returns the subset the seller genuinely offers, so a caller cannot mistake
 * "some were rejected" for "all were accepted".
 *
 * `offer` is the marketplace's own seller-to-variant relation — the same one
 * pricing isolation (C-2) scopes on — so this introduces no second notion of
 * ownership that could drift from the first.
 */
export const variantsOfferedBySeller = async (
  knex: any, seller_id: string, variant_ids: string[]
): Promise<Set<string>> => {
  if (!seller_id || variant_ids.length === 0) return new Set()
  const { rows } = await knex.raw(
    `SELECT DISTINCT variant_id FROM offer
      WHERE seller_id = :s AND variant_id = ANY(:ids) AND deleted_at IS NULL`,
    { s: seller_id, ids: variant_ids }
  )
  return new Set(rows.map((r: { variant_id: string }) => r.variant_id))
}

/** What a seller still has to measure — the catalogue's real state. */
export const shippabilitySummary = async (
  knex: any, seller_id: string, variant_ids?: string[]
) => {
  if (!seller_id) {
    throw new MeasurementRejected("seller_id is required to summarise shippability")
  }
  const { rows } = await knex.raw(
    variant_ids?.length
      ? `SELECT shippable_state, count(*)::int c FROM ubid_variant_shipping
          WHERE seller_id = :s AND variant_id = ANY(:ids) GROUP BY 1`
      : `SELECT shippable_state, count(*)::int c FROM ubid_variant_shipping
          WHERE seller_id = :s GROUP BY 1`,
    variant_ids?.length ? { s: seller_id, ids: variant_ids } : { s: seller_id }
  )
  const out: Record<string, number> = {
    SHIPPABLE: 0, INCOMPLETE: 0, NOT_SHIPPABLE: 0, DIGITAL: 0,
  }
  for (const r of rows) out[r.shippable_state] = r.c
  return out
}

/**
 * 🔒 The seller's own measurements for a set of variants.
 *
 * Scoped in the WHERE clause for the reason this file's header gives, and it is
 * the read the publish gate runs on: 193 of 250 live variants are offered by
 * 2-5 sellers, so "this variant is measured" is not a question that has one
 * answer. A variant with no row for THIS seller is simply absent from the map,
 * and absence is a refusal rather than a lookup somewhere else.
 */
export const variantShippingForSeller = async (
  knex: SqlRunner, seller_id: string, variant_ids: string[]
): Promise<Map<string, VariantShipping>> => {
  if (!seller_id) {
    throw new MeasurementRejected("seller_id is required to read measurements")
  }
  if (variant_ids.length === 0) return new Map()
  const { rows } = await knex.raw<VariantShipping>(
    `SELECT * FROM ubid_variant_shipping
      WHERE seller_id = :s AND variant_id = ANY(:ids)`,
    { s: seller_id, ids: [...new Set(variant_ids)] }
  )
  return new Map(rows.map((r) => [r.variant_id, r]))
}

export interface WorklistEntry {
  variant_id: string
  shippable_state: ShippableState
  /** Which of the four measurements are absent or non-positive. */
  missing: string[]
  source: DimensionSource
  /** False when this seller has no `ubid_variant_shipping` row at all. */
  has_measurements_row: boolean
  reason: string | null
}

/**
 * F-30 · The seller's worklist: what is blocking THEIR catalogue, item by item.
 *
 * `shippabilitySummary` answers "how many", and its signature is left alone.
 * It cannot answer this one, because it counts rows in
 * `ubid_variant_shipping` — and a seller who has never measured anything has
 * no rows, so the summary reports four zeros and the catalogue looks fine.
 * Today that is every seller: the table holds 0 rows against 250 offered
 * variants. The worklist therefore starts from `offer`, the seller-to-variant
 * relation, and treats a missing row as missing everything.
 *
 * The state is derived through `deriveShippableState`, not re-expressed in
 * SQL — a second copy of the rule in a CASE expression is a copy that drifts.
 */
export const shippabilityWorklist = async (
  knex: SqlRunner,
  seller_id: string,
  opts: { variant_ids?: string[]; limit?: number } = {}
): Promise<{
  total_offered: number
  blocked: number
  without_measurements_row: number
  entries: WorklistEntry[]
}> => {
  if (!seller_id) {
    throw new MeasurementRejected("seller_id is required to build a worklist")
  }
  const scoped = opts.variant_ids?.length ? [...new Set(opts.variant_ids)] : null
  const { rows } = await knex.raw<{
    variant_id: string
    weight_grams: number | null
    length_mm: number | null
    width_mm: number | null
    height_mm: number | null
    shippable_state: ShippableState | null
    source: DimensionSource | null
  }>(
    `SELECT o.variant_id, vs.weight_grams, vs.length_mm, vs.width_mm,
            vs.height_mm, vs.shippable_state, vs.source
       FROM (
         SELECT DISTINCT variant_id FROM offer
          WHERE seller_id = :s AND deleted_at IS NULL
            ${scoped ? "AND variant_id = ANY(:ids)" : ""}
       ) o
       LEFT JOIN ubid_variant_shipping vs
         ON vs.seller_id = :s AND vs.variant_id = o.variant_id
      ORDER BY o.variant_id`,
    scoped ? { s: seller_id, ids: scoped } : { s: seller_id }
  )

  const entries: WorklistEntry[] = []
  let without_measurements_row = 0
  for (const r of rows) {
    const has_measurements_row = r.shippable_state !== null
    if (!has_measurements_row) without_measurements_row++
    const candidate: Partial<VariantShipping> & { variant_id: string } = {
      variant_id: r.variant_id,
      weight_grams: r.weight_grams,
      length_mm: r.length_mm,
      width_mm: r.width_mm,
      height_mm: r.height_mm,
      shippable_state: r.shippable_state ?? undefined,
      source: r.source ?? "UNSET",
    }
    const gate = canPublishForCarrier(candidate)
    if (gate.ok) continue
    entries.push({
      variant_id: r.variant_id,
      shippable_state: deriveShippableState(candidate),
      missing: gate.missing,
      source: r.source ?? "UNSET",
      has_measurements_row,
      reason: gate.reason ?? null,
    })
  }

  return {
    total_offered: rows.length,
    blocked: entries.length,
    without_measurements_row,
    // Truncation is applied to the listing only; the counts above describe the
    // whole catalogue, so a paged worklist cannot read as a shorter backlog.
    entries: opts.limit && opts.limit > 0 ? entries.slice(0, opts.limit) : entries,
  }
}

/**
 * The import entry point (F-30, item 4).
 *
 * An importer calls this with whatever the source provided; it never fabricates
 * the fields the source lacks. Shopify supplies grams and no dimensions, so the
 * honest outcome of a Shopify import is a recorded weight and an INCOMPLETE
 * state — visible work, not a silent gap.
 */
export const applyImportedShipping = async (
  knex: any, mapped: VariantShipping
): Promise<VariantShipping & { missing: string[] }> =>
  upsertVariantShipping(knex, {
    seller_id: mapped.seller_id,
    variant_id: mapped.variant_id,
    weight_grams: mapped.weight_grams,
    length_mm: mapped.length_mm,
    width_mm: mapped.width_mm,
    height_mm: mapped.height_mm,
    package_type: mapped.package_type,
    shippable_state: mapped.shippable_state === "DIGITAL" ? "DIGITAL" : undefined,
    source: mapped.source,
    source_ref: mapped.source_ref ?? null,
  })
