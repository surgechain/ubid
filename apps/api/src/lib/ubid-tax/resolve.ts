/**
 * What rate applies to an address — and a loud refusal where upstream is quiet.
 *
 * The resolution order deliberately mirrors @medusajs/tax 2.18.0
 * (dist/services/tax-module-service.js:161 getTaxLines) rather than inventing a
 * second one: a province region is only consulted alongside its parent country
 * region, and a province rate outranks a country rate. Reusing the upstream
 * shape is the point — this module reads the same two tables upstream reads and
 * never computes a tax line of its own.
 *
 * What it adds is refusal. Upstream has two silent zero paths:
 *
 *   * tax-module-service.js:176 — `if (!parentRegion) { return [] }` for an
 *     address whose country has no tax region. Today that is every PH address:
 *     the seven regions present are de, dk, es, fr, gb, it and se.
 *   * an existing region with no tax_rate rows yields an empty rate list and
 *     therefore an empty tax-line list.
 *
 * Both are indistinguishable on an invoice from a correctly zero-rated sale,
 * so each one throws here instead.
 */

import { TaxRefusal } from "./errors"
import type {
  ResolvedTaxRegion,
  SqlRunner,
  TaxAddress,
  UpstreamTaxRate,
} from "./types"

export class TaxRegionMissing extends TaxRefusal {
  readonly country_code: string
  constructor(countryCode: string) {
    super(
      "TaxRegionMissing",
      "TAX_REGION_MISSING",
      `no tax region exists for country '${countryCode}'. ` +
        `@medusajs/tax returns zero tax lines for this address without raising, ` +
        `so the sale would be invoiced at ₱0.00 VAT. Refusing.`
    )
    this.country_code = countryCode
  }
}

export class TaxRateMissing extends TaxRefusal {
  readonly country_code: string
  readonly tax_region_id: string
  constructor(countryCode: string, taxRegionId: string) {
    super(
      "TaxRateMissing",
      "TAX_RATE_MISSING",
      `tax region ${taxRegionId} ('${countryCode}') exists but has no tax rate. ` +
        `A region without a rate charges nothing and reports nothing. ` +
        `Refusing rather than treating a missing rate as 0%.`
    )
    this.country_code = countryCode
    this.tax_region_id = taxRegionId
  }
}

export class TaxRateUnusable extends TaxRefusal {
  readonly tax_rate_id: string
  constructor(taxRateId: string, reason: string) {
    super(
      "TaxRateUnusable",
      "TAX_RATE_UNUSABLE",
      `tax rate ${taxRateId} cannot be used — ${reason}`
    )
    this.tax_rate_id = taxRateId
  }
}

const normalizeCountry = (code: string): string => code.trim().toLowerCase()

/**
 * Find the country region and, if the address names one, its province region.
 *
 * The country ("parent") region is mandatory: upstream will not look at a
 * province region whose parent is absent, so neither does this.
 */
export const resolveTaxRegion = async (
  knex: SqlRunner,
  address: TaxAddress
): Promise<ResolvedTaxRegion> => {
  const country = normalizeCountry(address.country_code)
  const province = address.province_code?.trim().toLowerCase() || null

  const { rows } = await knex.raw(
    `SELECT id, country_code, province_code, provider_id
       FROM tax_region
      WHERE country_code = :c
        AND deleted_at IS NULL
        AND (province_code IS NULL OR province_code = :p)`,
    { c: country, p: province }
  )

  const countryRow = rows.find((r) => r.province_code === null)
  if (!countryRow) {
    throw new TaxRegionMissing(country)
  }
  const provinceRow = province
    ? rows.find((r) => r.province_code === province)
    : undefined

  return {
    country_region_id: String(countryRow.id),
    province_region_id: provinceRow ? String(provinceRow.id) : null,
    provider_id:
      typeof countryRow.provider_id === "string" ? countryRow.provider_id : null,
  }
}

const rowToRate = (row: Record<string, unknown>): UpstreamTaxRate => ({
  id: String(row.id),
  tax_region_id: String(row.tax_region_id),
  rate: row.rate === null || row.rate === undefined ? null : Number(row.rate),
  code: String(row.code),
  name: String(row.name),
  is_default: row.is_default === true,
})

/**
 * The default rate for an address, province before country.
 *
 * Only `is_default` rates are considered. Rule-scoped rates (per product, per
 * product type, per shipping option) are how zero-rated and exempt goods would
 * be expressed, and which goods those are is an unruled owner decision — so
 * this resolver reports the default and nothing else rather than silently
 * applying a classification nobody has made.
 */
export const resolveDefaultRate = async (
  knex: SqlRunner,
  address: TaxAddress
): Promise<{ region: ResolvedTaxRegion; rate: UpstreamTaxRate }> => {
  const region = await resolveTaxRegion(knex, address)
  const regionIds = [region.province_region_id, region.country_region_id].filter(
    (id): id is string => id !== null
  )

  const { rows } = await knex.raw(
    `SELECT id, tax_region_id, rate, code, name, is_default
       FROM tax_rate
      WHERE tax_region_id = ANY(:ids)
        AND is_default = true
        AND deleted_at IS NULL`,
    { ids: regionIds }
  )

  if (rows.length === 0) {
    throw new TaxRateMissing(
      normalizeCountry(address.country_code),
      region.province_region_id ?? region.country_region_id
    )
  }

  const rates = rows.map(rowToRate)
  const preferred =
    (region.province_region_id
      ? rates.find((r) => r.tax_region_id === region.province_region_id)
      : undefined) ?? rates.find((r) => r.tax_region_id === region.country_region_id)

  if (!preferred) {
    throw new TaxRateMissing(
      normalizeCountry(address.country_code),
      region.country_region_id
    )
  }

  // `tax_rate.rate` is nullable and the system provider reads it as
  // `r.rate || 0` (@medusajs/tax/dist/providers/system.js), so a NULL rate
  // becomes a zero tax line with no complaint. A row that exists but says
  // nothing is worse than no row at all.
  if (preferred.rate === null) {
    throw new TaxRateUnusable(
      preferred.id,
      `its rate is NULL, which the system tax provider reads as 0%`
    )
  }

  return { region, rate: preferred }
}

/**
 * Convert an upstream percentage to the basis points this library computes in.
 *
 * `tax_rate.rate` is a 4-byte Postgres `real`. 12 is exact in binary floating
 * point and so are the halves and quarters VAT rates are usually expressed in,
 * but a rate that is not a whole number of basis points cannot be represented
 * in uBid's integer arithmetic, and rounding it here would change the rate
 * itself rather than an amount. That refuses.
 */
export const rateToBps = (rate: number): number => {
  const scaled = rate * 100
  const rounded = Math.round(scaled)
  if (Math.abs(scaled - rounded) > 1e-6) {
    throw new TaxRateUnusable(
      String(rate),
      `${rate}% is not a whole number of basis points; refusing to round a tax RATE`
    )
  }
  if (rounded < 0 || rounded > 10_000) {
    throw new TaxRateUnusable(String(rate), `${rate}% is outside 0–100%`)
  }
  return rounded
}
