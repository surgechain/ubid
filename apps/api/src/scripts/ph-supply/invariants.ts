/**
 * F-32 · The invariants PH fixture supply must satisfy, checked twice.
 *
 * `checkPlan` runs over the plan before anything is written, so a defective
 * plan never reaches the database. `auditDatabase` runs the same questions as
 * SQL against the rows that were actually written, because a plan that was
 * correct and a database that is correct are different claims — the live
 * database already demonstrates the gap, holding 0 of 250 measured variants and
 * 1,112 cloned peso prices that every upstream workflow accepted happily.
 *
 * Address validity is not re-implemented. It is delegated to the shipping
 * lane's own `validateOrigin`, which is the function a booking will call; an
 * address this file passed and that function later refuses would be a fixture
 * that looks shippable and is not.
 */

import {
  isValidPhPhone,
  isValidPhPostalCode,
  validateOrigin,
} from "../../lib/ubid-shipping/origin"
import type { PickupOrigin } from "../../lib/ubid-shipping/types"
import { isIsoProvinceName, NCR_PROVINCE_NAME, NCR_REGION_NAME } from "./provinces"
import { PH_EMPTY_DEPARTMENT_HANDLES } from "./catalog"
import {
  isMarked,
  isNameMarked,
  PH_FIXTURE_HANDLE_PREFIX,
  PH_FIXTURE_MARKER,
  PH_FIXTURE_SKU_PREFIX,
} from "./marker"
import { assertSellerSet, constantFxRatio, describeRatio } from "./pricing"
import type { ProvisioningPlan } from "./plan"

export interface Violation {
  rule: string
  subject: string
  detail: string
}

export interface SqlRunner {
  raw: (
    sql: string,
    binds?: Record<string, unknown>
  ) => Promise<{ rows: Record<string, unknown>[] }>
}

export const MIN_DEPARTMENTS = 6

const asOrigin = (
  seller_id: string,
  pickup: ProvisioningPlan["sellers"][number]["pickup"]
): Partial<PickupOrigin> => ({
  seller_id,
  contact_name: pickup.contact_name,
  contact_phone: pickup.contact_phone,
  country_code: pickup.country_code,
  region: pickup.region,
  province: pickup.province,
  city_municipality: pickup.city_municipality,
  barangay: pickup.barangay,
  street_address: pickup.street_address,
  postal_code: pickup.postal_code,
})

function checkSellers(plan: ProvisioningPlan, out: Violation[]): void {
  for (const seller of plan.sellers) {
    const subject = `seller:${seller.slug}`

    if (seller.currency_code !== "php") {
      out.push({
        rule: "seller.currency_is_php",
        subject,
        detail: `currency_code is "${seller.currency_code}"`,
      })
    }

    if (
      !isNameMarked(seller.name) ||
      !isMarked(seller.external_id) ||
      !isMarked(seller.description) ||
      seller.metadata.ubid_fixture !== PH_FIXTURE_MARKER ||
      seller.metadata.ubid_is_production_supply !== false
    ) {
      out.push({
        rule: "seller.marked",
        subject,
        detail: "the fixture marker is absent from name, external_id, description or metadata",
      })
    }

    const p = seller.pickup

    if (p.country_code !== "ph") {
      out.push({
        rule: "pickup.country_is_ph",
        subject,
        detail: `country_code is "${p.country_code}"`,
      })
    }

    const levels: Array<[string, string]> = [
      ["region", p.region],
      ["province", p.province],
      ["city_municipality", p.city_municipality],
      ["barangay", p.barangay],
    ]
    for (const [level, value] of levels) {
      if (typeof value !== "string" || value.trim().length === 0) {
        out.push({
          rule: "pickup.four_level_hierarchy",
          subject,
          detail: `${level} is blank`,
        })
      }
    }

    if (!isIsoProvinceName(p.province)) {
      out.push({
        rule: "pickup.province_is_iso_3166_2_ph",
        subject,
        detail: `"${p.province}" is not one of the ISO 3166-2:PH subdivision names`,
      })
    }

    if (p.ncr && (p.region !== NCR_REGION_NAME || p.province !== NCR_PROVINCE_NAME)) {
      out.push({
        rule: "pickup.ncr_has_no_province",
        subject,
        detail: `NCR address must carry region "${NCR_REGION_NAME}" and province "${NCR_PROVINCE_NAME}"`,
      })
    }

    if (!p.ncr && p.province === NCR_PROVINCE_NAME) {
      out.push({
        rule: "pickup.ncr_has_no_province",
        subject,
        detail: `province "${NCR_PROVINCE_NAME}" used outside NCR`,
      })
    }

    if (!isValidPhPostalCode(p.postal_code)) {
      out.push({
        rule: "pickup.postal_code_four_digits",
        subject,
        detail: `"${p.postal_code}" is not a four-digit PH postal code`,
      })
    }

    if (!isValidPhPhone(p.contact_phone)) {
      out.push({
        rule: "pickup.phone_reachable",
        subject,
        detail: `"${p.contact_phone}" is not a reachable PH number`,
      })
    }

    const origin = validateOrigin(asOrigin(seller.slug, p))
    if (!origin.ok) {
      out.push({
        rule: "pickup.accepted_by_shipping_lane",
        subject,
        detail: `validateOrigin refused: missing ${origin.missing.join(", ")}${
          origin.reason ? ` (${origin.reason})` : ""
        }`,
      })
    }
  }
}

function checkProducts(plan: ProvisioningPlan, out: Violation[]): void {
  const departments = new Set<string>()

  for (const product of plan.products) {
    const subject = `product:${product.handle}`
    departments.add(product.department_handle)

    if (!PH_EMPTY_DEPARTMENT_HANDLES.includes(product.department_handle)) {
      out.push({
        rule: "product.department_was_empty",
        subject,
        detail: `"${product.department_handle}" is not one of the twelve empty departments`,
      })
    }

    if (
      !isNameMarked(product.title) ||
      !product.handle.startsWith(PH_FIXTURE_HANDLE_PREFIX) ||
      product.metadata.ubid_fixture !== PH_FIXTURE_MARKER
    ) {
      out.push({
        rule: "product.marked",
        subject,
        detail: "the fixture marker is absent from title, handle or metadata",
      })
    }

    if (product.variants.length === 0) {
      out.push({
        rule: "product.has_variants",
        subject,
        detail: "no variants",
      })
    }

    for (const variant of product.variants) {
      if (!variant.sku.startsWith(PH_FIXTURE_SKU_PREFIX)) {
        out.push({
          rule: "variant.marked",
          subject: `variant:${variant.sku}`,
          detail: "SKU does not carry the fixture prefix",
        })
      }
    }
  }

  if (departments.size < MIN_DEPARTMENTS) {
    out.push({
      rule: "catalogue.department_breadth",
      subject: "catalogue",
      detail: `${departments.size} departments covered, S-13 requires at least ${MIN_DEPARTMENTS}`,
    })
  }
}

function checkMeasurements(plan: ProvisioningPlan, out: Violation[]): void {
  const byKey = new Map<string, ProvisioningPlan["measurements"][number]>()

  for (const m of plan.measurements) {
    const key = `${m.seller_slug}::${m.variant_sku}`
    const subject = `measurement:${key}`

    if (byKey.has(key)) {
      out.push({
        rule: "measurement.one_per_seller_variant",
        subject,
        detail: "duplicate (seller_id, variant_id) measurement in the plan",
      })
    }
    byKey.set(key, m)

    const dims: Array<[string, number]> = [
      ["weight_grams", m.weight_grams],
      ["length_mm", m.length_mm],
      ["width_mm", m.width_mm],
      ["height_mm", m.height_mm],
    ]
    for (const [field, value] of dims) {
      if (!Number.isInteger(value) || value <= 0) {
        out.push({
          rule: "measurement.positive_integer",
          subject,
          detail: `${field} is ${value}`,
        })
      }
    }

    if (m.source !== "ADMIN" || m.source_ref !== PH_FIXTURE_MARKER) {
      out.push({
        rule: "measurement.marked",
        subject,
        detail: `source/source_ref is ${m.source}/${m.source_ref}`,
      })
    }
  }

  for (const offer of plan.offers) {
    const key = `${offer.seller_slug}::${offer.variant_sku}`
    if (!byKey.has(key)) {
      out.push({
        rule: "measurement.every_offered_variant_measured",
        subject: `offer:${offer.sku}`,
        detail: `no measurement for ${key}`,
      })
    }
  }

  const offeredKeys = new Set(
    plan.offers.map((o) => `${o.seller_slug}::${o.variant_sku}`)
  )
  for (const key of byKey.keys()) {
    if (!offeredKeys.has(key)) {
      out.push({
        rule: "measurement.owner_offers_the_variant",
        subject: `measurement:${key}`,
        detail: "measurement owner does not offer the variant",
      })
    }
  }
}

function checkPrices(
  plan: ProvisioningPlan,
  foreignAmounts: readonly number[],
  out: Violation[]
): void {
  const php: number[] = []

  for (const offer of plan.offers) {
    const subject = `offer:${offer.sku}`

    if (offer.prices.length === 0) {
      out.push({ rule: "price.php_present", subject, detail: "no price" })
      continue
    }

    for (const price of offer.prices) {
      if (price.currency_code !== "php") {
        out.push({
          rule: "price.php_only",
          subject,
          detail: `a ${price.currency_code} price sits beside the peso price, which is how a converted pair appears`,
        })
        continue
      }
      try {
        assertSellerSet(price)
      } catch (error) {
        out.push({
          rule: "price.seller_set_basis",
          subject,
          detail: error instanceof Error ? error.message : String(error),
        })
        continue
      }
      php.push(price.amount)
    }

    if (!offer.sku.startsWith(PH_FIXTURE_SKU_PREFIX)) {
      out.push({
        rule: "offer.marked",
        subject,
        detail: "offer SKU does not carry the fixture prefix",
      })
    }
  }

  const finding = constantFxRatio(php, foreignAmounts)
  if (finding) {
    out.push({
      rule: "price.no_constant_fx_ratio",
      subject: "catalogue",
      detail: describeRatio(finding),
    })
  }
}

export function checkPlan(
  plan: ProvisioningPlan,
  foreignAmounts: readonly number[] = []
): Violation[] {
  const out: Violation[] = []
  checkSellers(plan, out)
  checkProducts(plan, out)
  checkMeasurements(plan, out)
  checkPrices(plan, foreignAmounts, out)
  return out
}

const num = (value: unknown): number => Number(value)

export async function auditDatabase(
  knex: SqlRunner,
  marker: string = PH_FIXTURE_MARKER
): Promise<Violation[]> {
  const out: Violation[] = []

  const { rows: sellers } = await knex.raw(
    `SELECT id, name, currency_code, external_id
       FROM seller
      WHERE external_id LIKE :pattern AND deleted_at IS NULL`,
    { pattern: `${marker}%` }
  )
  if (sellers.length === 0) {
    out.push({
      rule: "db.fixture_sellers_exist",
      subject: "seller",
      detail: `no seller carries external_id prefixed with ${marker}`,
    })
  }
  for (const row of sellers) {
    if (row.currency_code !== "php") {
      out.push({
        rule: "db.seller_currency_is_php",
        subject: `seller:${String(row.id)}`,
        detail: `currency_code is "${String(row.currency_code)}"`,
      })
    }
    if (!isNameMarked(row.name)) {
      out.push({
        rule: "db.seller_marked",
        subject: `seller:${String(row.id)}`,
        detail: "name does not carry the fixture marker",
      })
    }
  }

  const sellerIds = sellers.map((row) => String(row.id))

  const { rows: addresses } = await knex.raw(
    `SELECT seller_id, country_code, region, province, city_municipality,
            barangay, street_address, postal_code
       FROM ubid_seller_pickup_address
      WHERE seller_id = ANY(:ids) AND deleted_at IS NULL`,
    { ids: sellerIds }
  )
  const withAddress = new Set(addresses.map((row) => String(row.seller_id)))
  for (const id of sellerIds) {
    if (!withAddress.has(id)) {
      out.push({
        rule: "db.seller_has_pickup_address",
        subject: `seller:${id}`,
        detail: "no PH pickup address",
      })
    }
  }
  for (const row of addresses) {
    const subject = `pickup:${String(row.seller_id)}`
    if (String(row.country_code).toLowerCase() !== "ph") {
      out.push({
        rule: "db.pickup_country_is_ph",
        subject,
        detail: `country_code is "${String(row.country_code)}"`,
      })
    }
    for (const level of [
      "region",
      "province",
      "city_municipality",
      "barangay",
    ] as const) {
      const value = row[level]
      if (typeof value !== "string" || value.trim().length === 0) {
        out.push({
          rule: "db.pickup_four_level_hierarchy",
          subject,
          detail: `${level} is blank`,
        })
      }
    }
    if (!isIsoProvinceName(String(row.province))) {
      out.push({
        rule: "db.pickup_province_is_iso_3166_2_ph",
        subject,
        detail: `"${String(row.province)}" is not an ISO 3166-2:PH subdivision name`,
      })
    }
    if (!isValidPhPostalCode(row.postal_code)) {
      out.push({
        rule: "db.pickup_postal_code_four_digits",
        subject,
        detail: `"${String(row.postal_code)}" is not four digits`,
      })
    }
  }

  const { rows: unmeasured } = await knex.raw(
    `SELECT o.seller_id, o.variant_id, o.sku
       FROM offer o
       LEFT JOIN ubid_variant_shipping vs
         ON vs.seller_id = o.seller_id AND vs.variant_id = o.variant_id
      WHERE o.seller_id = ANY(:ids)
        AND o.deleted_at IS NULL
        AND (
          vs.variant_id IS NULL
          OR vs.weight_grams IS NULL OR vs.length_mm IS NULL
          OR vs.width_mm IS NULL OR vs.height_mm IS NULL
          OR vs.shippable_state <> 'SHIPPABLE'
        )`,
    { ids: sellerIds }
  )
  for (const row of unmeasured) {
    out.push({
      rule: "db.every_offered_variant_measured",
      subject: `offer:${String(row.sku)}`,
      detail: `(${String(row.seller_id)}, ${String(row.variant_id)}) has no complete SHIPPABLE measurement`,
    })
  }

  const { rows: unmarkedMeasurements } = await knex.raw(
    `SELECT seller_id, variant_id, source, source_ref
       FROM ubid_variant_shipping
      WHERE seller_id = ANY(:ids)
        AND (source_ref IS DISTINCT FROM :marker)`,
    { ids: sellerIds, marker }
  )
  for (const row of unmarkedMeasurements) {
    out.push({
      rule: "db.measurement_marked",
      subject: `measurement:${String(row.seller_id)}::${String(row.variant_id)}`,
      detail: `source_ref is ${String(row.source_ref)}`,
    })
  }

  const { rows: phpRows } = await knex.raw(
    `SELECT p.amount
       FROM offer o
       JOIN price_rule pr ON pr.attribute = 'offer_id' AND pr.value = o.id
                         AND pr.deleted_at IS NULL
       JOIN price p ON p.id = pr.price_id AND p.deleted_at IS NULL
      WHERE o.seller_id = ANY(:ids)
        AND o.deleted_at IS NULL
        AND p.currency_code = 'php'
        AND p.price_list_id IS NULL`,
    { ids: sellerIds }
  )
  if (phpRows.length === 0) {
    out.push({
      rule: "db.php_prices_present",
      subject: "price",
      detail: "fixture offers carry no peso price",
    })
  }

  const { rows: foreignOnFixture } = await knex.raw(
    `SELECT p.currency_code, count(*)::int AS n
       FROM offer o
       JOIN price_rule pr ON pr.attribute = 'offer_id' AND pr.value = o.id
                         AND pr.deleted_at IS NULL
       JOIN price p ON p.id = pr.price_id AND p.deleted_at IS NULL
      WHERE o.seller_id = ANY(:ids)
        AND o.deleted_at IS NULL
        AND p.currency_code <> 'php'
      GROUP BY p.currency_code`,
    { ids: sellerIds }
  )
  for (const row of foreignOnFixture) {
    out.push({
      rule: "db.php_only_on_fixture_offers",
      subject: "price",
      detail: `${num(row.n)} ${String(row.currency_code)} prices sit beside the peso prices`,
    })
  }

  const { rows: foreignRows } = await knex.raw(
    `SELECT DISTINCT p.amount
       FROM price p
      WHERE p.currency_code IN ('usd','eur')
        AND p.deleted_at IS NULL
        AND p.amount > 0`
  )

  const finding = constantFxRatio(
    phpRows.map((row) => num(row.amount)),
    foreignRows.map((row) => num(row.amount))
  )
  if (finding) {
    out.push({
      rule: "db.no_constant_fx_ratio",
      subject: "price",
      detail: describeRatio(finding),
    })
  }

  const { rows: registry } = await knex.raw(
    `SELECT object_kind, count(*)::int AS n
       FROM ubid_fixture_object
      WHERE marker = :marker
      GROUP BY object_kind`,
    { marker }
  )
  const registered = new Map(
    registry.map((row) => [String(row.object_kind), num(row.n)])
  )
  for (const kind of ["SELLER", "PRODUCT", "VARIANT_SHIPPING", "OFFER", "PICKUP_ADDRESS"]) {
    if (!registered.get(kind)) {
      out.push({
        rule: "db.fixture_registry_complete",
        subject: `ubid_fixture_object:${kind}`,
        detail: "no registry rows of this kind",
      })
    }
  }
  if ((registered.get("SELLER") ?? 0) !== sellers.length) {
    out.push({
      rule: "db.fixture_registry_complete",
      subject: "ubid_fixture_object:SELLER",
      detail: `${registered.get("SELLER") ?? 0} registry rows for ${sellers.length} fixture sellers`,
    })
  }

  return out
}

export function formatViolations(violations: readonly Violation[]): string {
  if (violations.length === 0) {
    return "no violations"
  }
  return violations
    .map((v) => `  [${v.rule}] ${v.subject} — ${v.detail}`)
    .join("\n")
}
