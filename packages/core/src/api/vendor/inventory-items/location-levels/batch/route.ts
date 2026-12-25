import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { batchInventoryItemLevelsWorkflow } from "@medusajs/core-flows"
import { HttpTypes } from "@mercurjs/types"

import { validateSellerStockLocation } from "../../../stock-locations/helpers"
import {
  validateSellerInventoryItem,
  validateSellerInventoryLevels,
} from "../../helpers"
import { VendorBatchInventoryItemLevelsType } from "../../validators"

export const POST = async (
  req: AuthenticatedMedusaRequest<VendorBatchInventoryItemLevelsType>,
  res: MedusaResponse<HttpTypes.VendorBatchInventoryItemLevelResponse>
) => {
  const body = req.validatedBody
  const sellerId = req.seller_context!.seller_id

  const upserted = [...(body.create ?? []), ...(body.update ?? [])]

  for (const inventoryItemId of new Set(
    upserted.map(({ inventory_item_id }) => inventory_item_id)
  )) {
    await validateSellerInventoryItem(req.scope, sellerId, inventoryItemId)
  }

  for (const locationId of new Set(
    upserted.map(({ location_id }) => location_id)
  )) {
    await validateSellerStockLocation(req.scope, sellerId, locationId)
  }

  await validateSellerInventoryLevels(req.scope, sellerId, body.delete ?? [])

  const { result } = await batchInventoryItemLevelsWorkflow(req.scope).run({
    input: {
      create: body.create ?? [],
      update: body.update ?? [],
      delete: body.delete ?? [],
      force: body.force ?? false,
    },
  })

  res.json({
    created: result.created,
    updated: result.updated,
    deleted: result.deleted,
  })
}
