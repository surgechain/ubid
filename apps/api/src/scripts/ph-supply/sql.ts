/**
 * F-32 · The writes that are raw SQL rather than a Medusa workflow.
 *
 * Pickup addresses and variant measurements go through the shipping lane's own
 * repository, not through hand-written INSERTs, so the fixture data is created
 * by the same code the vendor routes use — including `validateOrigin` and the
 * derived `shippable_state`. A fixture written by a private shortcut would
 * prove nothing about the path a real seller takes.
 *
 * Serviceability is left UNKNOWN. SERVICEABLE is a claim a carrier made, and
 * no carrier has confirmed these addresses.
 */

import { createPickupAddress, upsertVariantShipping } from "../../lib/ubid-shipping/repo"
import type { FixtureObjectKind } from "./marker"
import type { PlannedMeasurement, PlannedSeller, ProvisioningPlan } from "./plan"
import type { SqlRunner } from "./invariants"

export interface FixtureRegistration {
  kind: FixtureObjectKind
  object_id: string
  note?: string
}

export async function recordFixtureObjects(
  knex: SqlRunner,
  marker: string,
  batchRef: string,
  entries: readonly FixtureRegistration[]
): Promise<number> {
  let written = 0
  for (const entry of entries) {
    await knex.raw(
      `INSERT INTO ubid_fixture_object (marker, object_kind, object_id, batch_ref, note)
       VALUES (:marker, :kind, :id, :batch, :note)
       ON CONFLICT (object_kind, object_id) DO UPDATE
         SET batch_ref = EXCLUDED.batch_ref, note = EXCLUDED.note`,
      {
        marker,
        kind: entry.kind,
        id: entry.object_id,
        batch: batchRef,
        note: entry.note ?? null,
      }
    )
    written += 1
  }
  return written
}

export async function writePickupAddress(
  knex: SqlRunner,
  sellerId: string,
  seller: PlannedSeller
): Promise<string> {
  const row = await createPickupAddress(knex, sellerId, {
    label: seller.pickup.label,
    is_default: seller.pickup.is_default,
    contact_name: seller.pickup.contact_name,
    contact_phone: seller.pickup.contact_phone,
    country_code: seller.pickup.country_code,
    region: seller.pickup.region,
    province: seller.pickup.province,
    city_municipality: seller.pickup.city_municipality,
    barangay: seller.pickup.barangay,
    street_address: seller.pickup.street_address,
    postal_code: seller.pickup.postal_code,
    landmark: seller.pickup.landmark,
  })
  return String(row.id)
}

export async function writeMeasurements(
  knex: SqlRunner,
  measurements: readonly PlannedMeasurement[],
  sellerIdBySlug: ReadonlyMap<string, string>,
  variantIdBySku: ReadonlyMap<string, string>
): Promise<Array<{ seller_id: string; variant_id: string; shippable_state: string }>> {
  const written: Array<{
    seller_id: string
    variant_id: string
    shippable_state: string
  }> = []

  for (const measurement of measurements) {
    const sellerId = sellerIdBySlug.get(measurement.seller_slug)
    const variantId = variantIdBySku.get(measurement.variant_sku)
    if (!sellerId) {
      throw new Error(`no seller id resolved for "${measurement.seller_slug}"`)
    }
    if (!variantId) {
      throw new Error(`no variant id resolved for SKU "${measurement.variant_sku}"`)
    }

    const row = await upsertVariantShipping(knex, {
      seller_id: sellerId,
      variant_id: variantId,
      weight_grams: measurement.weight_grams,
      length_mm: measurement.length_mm,
      width_mm: measurement.width_mm,
      height_mm: measurement.height_mm,
      package_type: measurement.package_type,
      source: measurement.source,
      source_ref: measurement.source_ref,
    })

    written.push({
      seller_id: sellerId,
      variant_id: variantId,
      shippable_state: String(row.shippable_state),
    })
  }

  return written
}

export async function assertFixtureTablesPresent(knex: SqlRunner): Promise<void> {
  const { rows } = await knex.raw(
    `SELECT to_regclass('public.ubid_fixture_object') AS fixture,
            to_regclass('public.ubid_seed_seller_suspension') AS suspension,
            to_regclass('public.ubid_variant_shipping') AS variant_shipping,
            to_regclass('public.ubid_seller_pickup_address') AS pickup`
  )
  const row = rows[0] ?? {}
  const missing = Object.entries(row)
    .filter(([, value]) => value === null)
    .map(([key]) => key)
  if (missing.length > 0) {
    throw new Error(
      `missing tables: ${missing.join(", ")} — apply ops/migrations/2026-09-04-ubid-shipping.sql and ops/migrations/2026-12-25-ubid-ph-fixture-marker.sql first`
    )
  }
}

export function registrationsForPlan(
  plan: ProvisioningPlan,
  ids: {
    sellerIdBySlug: ReadonlyMap<string, string>
    memberIdBySlug: ReadonlyMap<string, string>
    productIdByHandle: ReadonlyMap<string, string>
    variantIdBySku: ReadonlyMap<string, string>
    offerIdBySku: ReadonlyMap<string, string>
    stockLocationIdBySlug: ReadonlyMap<string, string>
    pickupAddressIdBySlug: ReadonlyMap<string, string>
  }
): FixtureRegistration[] {
  const entries: FixtureRegistration[] = []

  for (const seller of plan.sellers) {
    const sellerId = ids.sellerIdBySlug.get(seller.slug)
    if (sellerId) {
      entries.push({ kind: "SELLER", object_id: sellerId, note: seller.slug })
    }
    const memberId = ids.memberIdBySlug.get(seller.slug)
    if (memberId) {
      entries.push({ kind: "MEMBER", object_id: memberId, note: seller.slug })
    }
    const locationId = ids.stockLocationIdBySlug.get(seller.slug)
    if (locationId) {
      entries.push({ kind: "STOCK_LOCATION", object_id: locationId, note: seller.slug })
    }
    const pickupId = ids.pickupAddressIdBySlug.get(seller.slug)
    if (pickupId) {
      entries.push({ kind: "PICKUP_ADDRESS", object_id: pickupId, note: seller.slug })
    }
  }

  for (const product of plan.products) {
    const productId = ids.productIdByHandle.get(product.handle)
    if (productId) {
      entries.push({
        kind: "PRODUCT",
        object_id: productId,
        note: product.department_handle,
      })
    }
    for (const variant of product.variants) {
      const variantId = ids.variantIdBySku.get(variant.sku)
      if (variantId) {
        entries.push({ kind: "VARIANT", object_id: variantId, note: variant.sku })
      }
    }
  }

  for (const measurement of plan.measurements) {
    const sellerId = ids.sellerIdBySlug.get(measurement.seller_slug)
    const variantId = ids.variantIdBySku.get(measurement.variant_sku)
    if (sellerId && variantId) {
      entries.push({
        kind: "VARIANT_SHIPPING",
        object_id: `${sellerId}::${variantId}`,
        note: measurement.packing_note,
      })
    }
  }

  for (const offer of plan.offers) {
    const offerId = ids.offerIdBySku.get(offer.sku)
    if (offerId) {
      entries.push({ kind: "OFFER", object_id: offerId, note: offer.seller_slug })
    }
  }

  return entries
}
