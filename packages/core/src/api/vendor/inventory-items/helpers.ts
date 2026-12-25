import { MedusaContainer } from "@medusajs/framework"
import {
  ContainerRegistrationKeys,
  MedusaError,
} from "@medusajs/framework/utils"

export const refetchInventoryItem = async (
  inventoryItemId: string,
  scope: MedusaContainer,
  fields: string[]
) => {
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)

  const {
    data: [inventoryItem],
  } = await query.graph({
    entity: "inventory_item",
    filters: { id: inventoryItemId },
    fields,
  })

  return inventoryItem
}

export const validateSellerInventoryItem = async (
  scope: MedusaContainer,
  sellerId: string,
  inventoryItemId: string
) => {
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)

  const {
    data: [sellerInventoryItem],
  } = await query.graph({
    entity: "inventory_item_seller",
    filters: {
      seller_id: sellerId,
      inventory_item_id: inventoryItemId,
    },
    fields: ["seller_id"],
  })

  if (!sellerInventoryItem) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Inventory item with id: ${inventoryItemId} was not found`
    )
  }
}

/**
 * Inventory levels are deleted by their own id, which carries no seller scope.
 * Resolving each id back to its inventory item is what makes the item-level
 * ownership check reachable from a batch payload.
 */
export const validateSellerInventoryLevels = async (
  scope: MedusaContainer,
  sellerId: string,
  inventoryLevelIds: string[],
  inventoryItemId?: string
) => {
  if (!inventoryLevelIds.length) {
    return
  }

  const query = scope.resolve(ContainerRegistrationKeys.QUERY)

  const { data: levels } = await query.graph({
    entity: "inventory_level",
    filters: { id: inventoryLevelIds },
    fields: ["id", "inventory_item_id"],
  })

  const itemIdByLevelId = new Map<string, string>(
    (levels as { id: string; inventory_item_id: string }[]).map((level) => [
      level.id,
      level.inventory_item_id,
    ])
  )

  for (const levelId of inventoryLevelIds) {
    const itemId = itemIdByLevelId.get(levelId)

    if (!itemId || (inventoryItemId && itemId !== inventoryItemId)) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `Inventory level with id: ${levelId} was not found`
      )
    }
  }

  for (const itemId of new Set(itemIdByLevelId.values())) {
    await validateSellerInventoryItem(scope, sellerId, itemId)
  }
}
