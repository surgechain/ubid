import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { sellerIdFrom } from "../../../../lib/ubid-import/seller"
import {
  shippabilitySummary,
  upsertVariantShipping,
  variantsOfferedBySeller,
} from "../../../../lib/ubid-shipping/repo"

/**
 * F-30 · The seller's entry path for real measurements.
 *
 * 🔑 `shippable_state` is DERIVED here, never taken from the request except for
 * the two deliberate declarations. A client able to post `SHIPPABLE` could
 * declare an unmeasured product shippable, which is precisely the defect.
 *
 * 🔒🔑 Every variant in the request is checked against `offer` before anything
 * is written. The header seller id previously only gated the 400 and stamped
 * `source_ref`; because the table was keyed on `variant_id` alone, any seller
 * could overwrite any other seller's measurements for a shared variant — and
 * 193 of 250 live variants are offered by 2-5 sellers. The check is a SQL
 * scope in `variantsOfferedBySeller`, not a condition in this handler, so a
 * future route cannot reintroduce the hole by forgetting it.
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
  // Scoped to the caller: a seller's worklist is their own measurements, and
  // the unscoped count leaked how many other sellers had measured a variant.
  res.json({ summary: await shippabilitySummary(knex, sellerId, ids) })
}

export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  }
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const body = (req.body ?? {}) as any
  const items: any[] = Array.isArray(body.variants) ? body.variants : [body]

  for (const item of items) {
    if (!item?.variant_id) {
      return res.status(400).json({ message: "variant_id is required" })
    }
  }

  // Authorize the whole batch before writing any of it. Partial application
  // would leave the seller unable to tell which measurements landed, and a
  // batch mixing owned and unowned variants is a probe, not a typo.
  const requested: string[] = items.map((i) => i.variant_id)
  const owned = await variantsOfferedBySeller(knex, sellerId, requested)
  const refused = requested.filter((id) => !owned.has(id))
  if (refused.length > 0) {
    return res.status(403).json({
      message: "a seller may only record measurements for variants they offer",
      refused_variant_ids: refused,
    })
  }

  const results: Awaited<ReturnType<typeof upsertVariantShipping>>[] = []
  for (const item of items) {
    const declared = item.shippable_state === "DIGITAL" || item.shippable_state === "NOT_SHIPPABLE"
      ? item.shippable_state
      : undefined
    results.push(await upsertVariantShipping(knex, {
      seller_id: sellerId,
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
