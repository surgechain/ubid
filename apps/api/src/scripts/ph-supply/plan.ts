/**
 * F-32 · The provisioning plan.
 *
 * The plan is pure data computed from `sellers.ts` and `catalog.ts`, with no
 * container and no database. Everything that can be wrong about the generated
 * supply — a missing barangay, an unmeasured variant, a peso price with the
 * wrong basis, an unmarked object — is therefore decidable before a single row
 * is written, and is decided by `invariants.ts` against this structure rather
 * than against whatever happens to land in the database afterwards.
 *
 * Variants have no id until Medusa creates them, so the plan keys measurements
 * and offers on SKU. Every SKU carries the fixture marker prefix.
 */

import { PH_CATALOG, type FixtureProduct, type ParcelMeasurement } from "./catalog"
import {
  batchRef,
  fixtureMetadata,
  markedEmail,
  markedExternalId,
  markedHandle,
  markedName,
  markedSku,
  PH_FIXTURE_CARD,
  PH_FIXTURE_MARKER,
  type FixtureMetadata,
} from "./marker"
import { sellerBySlug, PH_SELLERS, type PackingProfile } from "./sellers"
import { sellerSetPhp, type AuthoredPhpPrice } from "./pricing"

export interface PlannedPickupAddress {
  label: string
  contact_name: string
  contact_phone: string
  country_code: string
  region: string
  province: string
  city_municipality: string
  barangay: string
  street_address: string
  postal_code: string
  landmark: string
  is_default: boolean
  ncr: boolean
}

export interface PlannedSeller {
  slug: string
  name: string
  email: string
  external_id: string
  currency_code: string
  description: string
  metadata: FixtureMetadata
  member: { email: string; first_name: string; last_name: string }
  seller_address: {
    name: string
    company: string
    address_1: string
    city: string
    province: string
    postal_code: string
    country_code: string
    phone: string
    metadata: FixtureMetadata
  }
  stock_location: {
    name: string
    address_1: string
    city: string
    province: string
    postal_code: string
    country_code: string
  }
  pickup: PlannedPickupAddress
  packing: PackingProfile
}

export interface PlannedVariant {
  sku: string
  title: string
  product_handle: string
  parcel: ParcelMeasurement
}

export interface PlannedProduct {
  handle: string
  title: string
  description: string
  department_handle: string
  metadata: FixtureMetadata
  variants: PlannedVariant[]
}

export interface PlannedMeasurement {
  seller_slug: string
  variant_sku: string
  weight_grams: number
  length_mm: number
  width_mm: number
  height_mm: number
  package_type: PackingProfile["package_type"]
  source: "ADMIN"
  source_ref: string
  packing_note: string
}

export interface PlannedOffer {
  sku: string
  seller_slug: string
  variant_sku: string
  product_handle: string
  prices: AuthoredPhpPrice[]
}

export interface ProvisioningPlan {
  marker: string
  card: string
  batch_ref: string
  sellers: PlannedSeller[]
  products: PlannedProduct[]
  measurements: PlannedMeasurement[]
  offers: PlannedOffer[]
}

const packedParcel = (
  parcel: ParcelMeasurement,
  packing: PackingProfile
): Omit<ParcelMeasurement, never> => ({
  weight_grams: parcel.weight_grams + packing.added_grams,
  length_mm: parcel.length_mm + packing.added_length_mm,
  width_mm: parcel.width_mm + packing.added_width_mm,
  height_mm: parcel.height_mm + packing.added_height_mm,
})

const planSeller = (slug: string, batch: string): PlannedSeller => {
  const fixture = sellerBySlug(slug)
  const metadata = fixtureMetadata(batch)
  const l = fixture.locality
  return {
    slug: fixture.slug,
    name: markedName(fixture.name),
    email: markedEmail(fixture.slug),
    external_id: markedExternalId("SELLER", fixture.slug),
    currency_code: "php",
    description: `${fixture.description} ${PH_FIXTURE_MARKER}`,
    metadata,
    member: {
      email: markedEmail(fixture.slug),
      first_name: fixture.first_name,
      last_name: fixture.last_name,
    },
    seller_address: {
      name: markedName(fixture.name),
      company: markedName(fixture.name),
      address_1: `${fixture.street_address}, Barangay ${l.barangay}`,
      city: l.city_municipality,
      province: l.province,
      postal_code: l.postal_code,
      country_code: "ph",
      phone: fixture.contact_phone,
      metadata,
    },
    stock_location: {
      name: `${markedName(fixture.name)} Pickup Point`,
      address_1: `${fixture.street_address}, Barangay ${l.barangay}`,
      city: l.city_municipality,
      province: l.province,
      postal_code: l.postal_code,
      country_code: "ph",
    },
    pickup: {
      label: `${markedName(fixture.name)} default pickup`,
      contact_name: fixture.contact_name,
      contact_phone: fixture.contact_phone,
      country_code: "ph",
      region: l.region,
      province: l.province,
      city_municipality: l.city_municipality,
      barangay: l.barangay,
      street_address: fixture.street_address,
      postal_code: l.postal_code,
      landmark: fixture.landmark,
      is_default: true,
      ncr: l.ncr,
    },
    packing: fixture.packing,
  }
}

const planProduct = (
  product: FixtureProduct,
  batch: string
): PlannedProduct => {
  const handle = markedHandle(product.slug)
  return {
    handle,
    title: `${markedName(product.title)}`,
    description: product.description,
    department_handle: product.department_handle,
    metadata: fixtureMetadata(batch),
    variants: product.variants.map((variant) => ({
      sku: markedSku([product.slug, variant.sku_suffix]),
      title: variant.label,
      product_handle: handle,
      parcel: variant.parcel,
    })),
  }
}

export function buildPlan(stamp: string): ProvisioningPlan {
  const batch = batchRef(stamp)

  const sellers = PH_SELLERS.map((s) => planSeller(s.slug, batch))
  const sellerBySlugMap = new Map(sellers.map((s) => [s.slug, s]))
  const products = PH_CATALOG.map((p) => planProduct(p, batch))

  const measurements: PlannedMeasurement[] = []
  const offers: PlannedOffer[] = []
  const measured = new Set<string>()

  PH_CATALOG.forEach((product, productIndex) => {
    const planned = products[productIndex]
    product.variants.forEach((variant, variantIndex) => {
      const plannedVariant = planned.variants[variantIndex]
      for (const offer of variant.offers) {
        const seller = sellerBySlugMap.get(offer.seller)
        if (!seller) {
          throw new Error(
            `catalogue offer names seller "${offer.seller}", which is not a PH fixture seller`
          )
        }

        offers.push({
          sku: markedSku([offer.seller, product.slug, variant.sku_suffix]),
          seller_slug: seller.slug,
          variant_sku: plannedVariant.sku,
          product_handle: planned.handle,
          prices: [
            sellerSetPhp(offer.php, seller.name, offer.reference),
          ],
        })

        const key = `${seller.slug}::${plannedVariant.sku}`
        if (measured.has(key)) {
          continue
        }
        measured.add(key)
        const packed = packedParcel(variant.parcel, seller.packing)
        measurements.push({
          seller_slug: seller.slug,
          variant_sku: plannedVariant.sku,
          weight_grams: packed.weight_grams,
          length_mm: packed.length_mm,
          width_mm: packed.width_mm,
          height_mm: packed.height_mm,
          package_type: seller.packing.package_type,
          source: "ADMIN",
          source_ref: PH_FIXTURE_MARKER,
          packing_note: seller.packing.note,
        })
      }
    })
  })

  return {
    marker: PH_FIXTURE_MARKER,
    card: PH_FIXTURE_CARD,
    batch_ref: batch,
    sellers,
    products,
    measurements,
    offers,
  }
}
