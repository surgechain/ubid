/**
 * F-31 intake — Philippine seller origin addresses from a CSV the owner supplies.
 *
 * 🔑 This module NEVER invents an address. There is no default city, no
 * fallback province, no placeholder phone. uBid currently has no Philippine
 * origin address of any kind; the 40 Berlin rows in `seller_address` are test
 * data (40 rows, 2 distinct streets, all inside the 2026-09-02..04 probe
 * window) and are left untouched.
 *
 * 🔑 Province is an ISO 3166-2:PH code, never a name. The 77 entries are read
 * from the single copy the repository already keeps, so a mistyped province
 * becomes an unresolvable code and a refusal — rather than a plausible-looking
 * address that a carrier silently fails to collect from.
 *
 * 🔑 Supplying addresses does NOT make a seller serviceable. Verification
 * demands a connected carrier, so J&T credentials remain a separate blocker.
 * This intake makes the gate passable; it does not pass it.
 */

import { PH_PROVINCES } from "../../scripts/ph-supply/provinces"
import { IntakeRefusal } from "./errors"

export interface OriginRow {
  seller_id: string
  address_1: string
  address_2: string | null
  city: string
  province_code: string
  province_name: string
  postal_code: string
  country_code: "ph"
  phone: string
  company: string | null
  first_name: string | null
  last_name: string | null
}

export const ORIGIN_COLUMNS = [
  "seller_id",
  "address_1",
  "address_2",
  "city",
  "province",
  "postal_code",
  "country_code",
  "phone",
  "company",
  "first_name",
  "last_name",
] as const

const required = (
  rowNo: number,
  column: string,
  raw: string,
  remedy = "required"
): string | IntakeRefusal => {
  const v = (raw ?? "").trim()
  return v === "" ? new IntakeRefusal(rowNo, column, v, remedy) : v
}

export const validateOriginRow = (
  rowNo: number,
  rec: Record<string, string>
): { row?: OriginRow; refusals: IntakeRefusal[] } => {
  const refusals: IntakeRefusal[] = []
  const take = (col: string, remedy?: string): string => {
    const r = required(rowNo, col, rec[col] ?? "", remedy)
    if (r instanceof IntakeRefusal) {
      refusals.push(r)
      return ""
    }
    return r
  }

  const seller_id = take("seller_id")
  const address_1 = take("address_1", "required — street and number")
  const city = take("city")

  // Province: ISO code only.
  const provinceRaw = (rec.province ?? "").trim().toUpperCase()
  let province_name = ""
  if (provinceRaw === "") {
    refusals.push(
      new IntakeRefusal(
        rowNo,
        "province",
        provinceRaw,
        "required — use the ISO 3166-2:PH code, e.g. PH-CAV; Metro Manila is PH-00"
      )
    )
  } else if (!(provinceRaw in PH_PROVINCES)) {
    refusals.push(
      new IntakeRefusal(
        rowNo,
        "province",
        provinceRaw,
        "not an ISO 3166-2:PH code — this intake takes the code, not the province " +
          "name, so a typo fails here instead of becoming an address no carrier can collect from"
      )
    )
  } else {
    province_name = PH_PROVINCES[provinceRaw]
  }

  const postal_code = (rec.postal_code ?? "").trim()
  if (!/^\d{4}$/.test(postal_code)) {
    refusals.push(
      new IntakeRefusal(rowNo, "postal_code", postal_code, "must be exactly 4 digits")
    )
  }

  const country_code = (rec.country_code ?? "").trim().toLowerCase()
  if (country_code !== "ph") {
    refusals.push(
      new IntakeRefusal(
        rowNo,
        "country_code",
        country_code,
        "must be `ph` — this intake exists to create Philippine origins and will not " +
          "create an origin anywhere else"
      )
    )
  }

  const phone = (rec.phone ?? "").trim().replace(/[\s-]/g, "")
  if (!/^\+63\d{9,10}$/.test(phone)) {
    refusals.push(
      new IntakeRefusal(
        rowNo,
        "phone",
        phone,
        "must be E.164 beginning +63, e.g. +639171234567 — carriers reject anything else"
      )
    )
  }

  const company = (rec.company ?? "").trim() || null
  const first_name = (rec.first_name ?? "").trim() || null
  const last_name = (rec.last_name ?? "").trim() || null
  if (!company && !first_name && !last_name) {
    refusals.push(
      new IntakeRefusal(
        rowNo,
        "company",
        "",
        "supply a pickup contact — company, or first_name and last_name; a rider " +
          "arriving with no name to ask for is a failed collection"
      )
    )
  }

  if (refusals.length) return { refusals }
  return {
    row: {
      seller_id,
      address_1,
      address_2: (rec.address_2 ?? "").trim() || null,
      city,
      province_code: provinceRaw,
      province_name,
      postal_code,
      country_code: "ph",
      phone,
      company,
      first_name,
      last_name,
    },
    refusals: [],
  }
}
