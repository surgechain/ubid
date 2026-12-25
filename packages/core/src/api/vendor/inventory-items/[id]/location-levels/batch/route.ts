import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { batchInventoryItemLevelsWorkflow } from "@medusajs/core-flows"
import { HttpTypes } from "@mercurjs/types"

import { validateSellerStockLocation } from "../../../../stock-locations/helpers"
import {
  validateSellerInventoryItem,
  validateSellerInventoryLevels,
} from "../../../helpers"
import { VendorBatchInventoryItemLocationsLevelType } from "../../../validators"

export const POST = async (
  req: AuthenticatedMedusaRequest<VendorBatchInventoryItemLocationsLevelType>,
  res: MedusaResponse<HttpTypes.VendorBatchInventoryItemLevelResponse>
) => {
  const { id } = req.params
  const sellerId = req.seller_context!.seller_id

  await validateSellerInventoryItem(req.scope, sellerId, id)

  for (const locationId of new Set(
    [
      ...(req.validatedBody.create ?? []),
      ...(req.validatedBody.update ?? []),
    ].map(({ location_id }) => location_id)
  )) {
    await validateSellerStockLocation(req.scope, sellerId, locationId)
  }

  await validateSellerInventoryLevels(
    req.scope,
    sellerId,
    req.validatedBody.delete ?? [],
    id
  )

  const { result } = await batchInventoryItemLevelsWorkflow(req.scope).run({
    input: {
      delete: req.validatedBody.delete ?? [],
      create:
        req.validatedBody.create?.map((c) => ({
          ...c,
          inventory_item_id: id,
        })) ?? [],
      // `id` is dropped, never forwarded. The inventory module resolves the
      // level from (inventory_item_id, location_id) and then does
      // `{ id, ...update }` — the caller's id wins, so a forwarded id selects
      // another seller's level row by primary key and reparents it to this
      // caller's item and location, with no seller scope anywhere in that
      // write. Today the partial unique index on
      // (inventory_item_id, location_id) makes the reparent collide, but that
      // is a storage constraint, not authorization. The validator still
      // accepts `id` so existing clients that echo a level back are not
      // rejected; it is simply ignored.
      update:
        req.validatedBody.update?.map(({ id: _ignoredLevelId, ...u }) => ({
          ...u,
          inventory_item_id: id,
        })) ?? [],
      force: req.validatedBody.force ?? false,
    },
  })

  res.json({
    created: result.created,
    updated: result.updated,
    deleted: result.deleted,
  })
}
