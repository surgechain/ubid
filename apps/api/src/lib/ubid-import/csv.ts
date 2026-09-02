import crypto from "crypto"
import type { ImportRawRow, NormalisedItem } from "./types"

/**
 * Minimal RFC4180-ish CSV reader. Deliberately dependency-free: the Golden
 * Slice is proving the pipeline, not picking a parser. Handles quoted fields,
 * escaped quotes and embedded newlines, which is where naive split(",") dies on
 * real seller spreadsheets.
 */
export const parseCsv = (text: string): ImportRawRow[] => {
  const rows: string[][] = []
  let row: string[] = []
  let field = ""
  let inQuotes = false

  const pushField = () => { row.push(field); field = "" }
  const pushRow = () => { if (row.length) rows.push(row); row = [] }

  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++ } else { inQuotes = false }
      } else { field += c }
      continue
    }
    if (c === '"') { inQuotes = true; continue }
    if (c === ",") { pushField(); continue }
    if (c === "\r") { continue }
    if (c === "\n") { pushField(); pushRow(); continue }
    field += c
  }
  pushField()
  pushRow()

  if (!rows.length) return []
  const header = rows[0].map((h) => h.trim().toLowerCase())
  return rows.slice(1)
    .filter((r) => r.some((c) => c.trim() !== ""))
    .map((r) => {
      const o: ImportRawRow = {}
      header.forEach((h, i) => { o[h] = (r[i] ?? "").trim() })
      return o
    })
}

const num = (v: string | undefined): number | null => {
  if (v === undefined || v === null || v.trim() === "") return null
  const n = Number(String(v).replace(/[, ]/g, ""))
  return Number.isFinite(n) ? n : null
}

/** GTIN check digit. A barcode that fails this is treated as absent, not as
 *  evidence — bad barcodes are common in seller data and a wrong match is
 *  worse than no match. */
export const isValidGtin = (raw: string | null): boolean => {
  if (!raw) return false
  const s = raw.replace(/\D/g, "")
  if (![8, 12, 13, 14].includes(s.length)) return false
  const digits = s.split("").map(Number)
  const check = digits.pop() as number
  let sum = 0
  digits.reverse().forEach((d, i) => { sum += d * (i % 2 === 0 ? 3 : 1) })
  return (10 - (sum % 10)) % 10 === check
}

export const normalise = (raw: ImportRawRow): NormalisedItem => {
  const gtinRaw = raw["gtin"] || raw["ean"] || raw["upc"] || raw["barcode"] || null
  return {
    external_id: raw["external_id"] || raw["id"] || null,
    sku: raw["sku"] || null,
    gtin: isValidGtin(gtinRaw) ? gtinRaw!.replace(/\D/g, "") : null,
    brand: raw["brand"] || null,
    title: raw["title"] || raw["product"] || null,
    variant_title: raw["variant"] || raw["variant_title"] || null,
    price: num(raw["price"]),
    currency_code: (raw["currency"] || raw["currency_code"] || "php").toLowerCase(),
    quantity: num(raw["quantity"] ?? raw["qty"]),
    category: raw["category"] || null,
  }
}

export const contentHash = (n: NormalisedItem): string =>
  crypto.createHash("sha256").update(JSON.stringify(n)).digest("hex")

/** Validation is deliberately strict and explicit: an item that cannot become a
 *  sellable offer must never reach the matcher pretending it can. */
export const validate = (n: NormalisedItem, rawGtin: string | null): string[] => {
  const errs: string[] = []
  if (!n.sku) errs.push("missing sku")
  if (n.price === null) errs.push("missing price")
  else if (n.price <= 0) errs.push("price must be greater than zero")
  if (n.quantity === null) errs.push("missing quantity")
  else if (n.quantity < 0) errs.push("quantity cannot be negative")
  if (n.currency_code && n.currency_code !== "php") {
    errs.push(`unsupported currency '${n.currency_code}' (uBid PH accepts php)`)
  }
  if (rawGtin && !n.gtin) errs.push("gtin failed check-digit validation and was discarded")
  if (!n.gtin && !n.title && !n.sku)
    errs.push("row has no gtin, title or sku to identify the product by")
  return errs
}
