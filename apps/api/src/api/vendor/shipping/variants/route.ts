import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { sellerIdFrom } from "../../../../lib/ubid-import/seller"
import { shippabilitySummary, upsertVariantShipping } from "../../../../lib/ubid-shipping/repo"

/**
 * F-30 · The seller's entry path for real measurements.
 *
 * 🔑 `shippable_state` is DERIVED here, never taken from the request except for
 * the two deliberate declarations. A client able to post `SHIPPABLE` could
 * declare an unmeasured product shippable, which is precisely the defect.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  }
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const ids = typeof req.query.variant_ids === "string"
    ? (req.query.variant_ids as string).split(",").filter(Boolean)
    : undefined
  res.json({ summary: await shippabilitySummary(knex, ids) })
}

export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  }
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const body = (req.body ?? {}) as any
  const items: any[] = Array.isArray(body.variants) ? body.variants : [body]

  const results = []
  for (const item of items) {
    if (!item?.variant_id) {
      return res.status(400).json({ message: "variant_id is required" })
    }
    const declared = item.shippable_state === "DIGITAL" || item.shippable_state === "NOT_SHIPPABLE"
      ? item.shippable_state
      : undefined
    results.push(await upsertVariantShipping(knex, {
      variant_id: item.variant_id,
      weight_grams: item.weight_grams ?? null,
      length_mm: item.length_mm ?? null,
      width_mm: item.width_mm ?? null,
      height_mm: item.height_mm ?? null,
      package_type: item.package_type,
      shippable_state: declared,
      // The seller is the source of record for what they typed.
      source: "SELLER",
      source_ref: sellerId,
    }))
  }
  res.json({ variants: results })
}
