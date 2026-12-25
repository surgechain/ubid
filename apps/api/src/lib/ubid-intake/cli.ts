/**
 * F-30 / F-31 — what data is still owed, and by whom.
 *
 * Read-only. It writes nothing, applies nothing, and invents nothing. Run it
 * before and after an import; the difference is the import's real effect.
 *
 *   bun run ops/intake/check.ts
 *
 * Exit codes mirror the other uBid gates:
 *   0  nothing owed — every offered variant is measured and every shipping
 *      seller has a Philippine origin
 *   1  data owed (the normal state today)
 *   2  the check could not run
 *
 * 🔑 It reports owed data as a count of (seller, variant) PAIRS, not variants.
 * 193 of 250 live variants are offered by several sellers and each seller packs
 * its own parcel, so a per-variant number understates the work by more than 2x.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

const url = (): string => {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL
  const envFile = path.join(__dirname, "../../../.env")
  for (const line of fs.readFileSync(envFile, "utf8").split("\n")) {
    const m = /^\s*DATABASE_URL\s*=\s*(.*)$/.exec(line)
    if (m) return m[1].trim().replace(/^["']|["']$/g, "")
  }
  throw new Error("no DATABASE_URL")
}

const main = async (): Promise<number> => {
  const c = new Client({ connectionString: url() })
  await c.connect()
  try {
    const owedMeasurements = await c.query(`
      SELECT o.seller_id, count(*)::int AS pairs
        FROM offer o
        JOIN seller s ON s.id = o.seller_id
       WHERE o.deleted_at IS NULL
         -- Demo rows are SIMULATED and are not work owed. See
         -- apps/api/src/scripts/seed-demo-storefront.ts.
         AND coalesce(s.metadata->>'is_demo','') <> 'true'
         AND NOT EXISTS (
           SELECT 1 FROM ubid_variant_shipping vs
            WHERE vs.seller_id = o.seller_id
              AND vs.variant_id = o.variant_id
              AND vs.weight_grams IS NOT NULL
              AND vs.length_mm   IS NOT NULL
              AND vs.width_mm    IS NOT NULL
              AND vs.height_mm   IS NOT NULL)
       GROUP BY o.seller_id ORDER BY 2 DESC`)

    const unsourced = await c.query(`
      SELECT count(*)::int AS n FROM ubid_variant_shipping
       WHERE weight_grams IS NOT NULL AND source = 'UNSET'`)

    const owedOrigins = await c.query(`
      SELECT s.id AS seller_id
        FROM seller s
       WHERE s.deleted_at IS NULL
         AND coalesce(s.metadata->>'is_demo','') <> 'true'
         AND EXISTS (SELECT 1 FROM offer o WHERE o.seller_id = s.id AND o.deleted_at IS NULL)
         AND NOT EXISTS (
           SELECT 1 FROM seller_address a
            WHERE a.seller_id = s.id AND a.deleted_at IS NULL
              AND lower(a.country_code) = 'ph')
       ORDER BY 1`)

    const totalPairs = owedMeasurements.rows.reduce(
      (a: number, r: any) => a + r.pairs, 0)

    console.log("F-30 · measurements owed")
    console.log(`  (seller, variant) pairs with no complete measurement: ${totalPairs}`)
    for (const r of owedMeasurements.rows.slice(0, 10)) {
      console.log(`    ${r.seller_id}  ${r.pairs}`)
    }
    if (owedMeasurements.rows.length > 10) {
      console.log(`    … and ${owedMeasurements.rows.length - 10} more sellers`)
    }
    const u = unsourced.rows[0].n
    if (u > 0) {
      console.log(
        `  ⚠ ${u} row(s) carry a weight with source = UNSET — a measurement no ` +
        `source stands behind. Do not let an import silently overwrite or trust these.`
      )
    }

    console.log("")
    console.log("F-31 · Philippine origin addresses owed")
    console.log(`  sellers with offers but no PH origin: ${owedOrigins.rowCount}`)
    for (const r of owedOrigins.rows.slice(0, 10)) console.log(`    ${r.seller_id}`)
    if ((owedOrigins.rowCount ?? 0) > 10) {
      console.log(`    … and ${(owedOrigins.rowCount ?? 0) - 10} more`)
    }
    console.log("")
    console.log(
      "Supplying both does NOT make a seller serviceable: verification demands a " +
      "connected carrier, so J&T credentials remain a separate blocker."
    )
    return totalPairs === 0 && owedOrigins.rowCount === 0 ? 0 : 1
  } finally {
    await c.end()
  }
}

export { main }
