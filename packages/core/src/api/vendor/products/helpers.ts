import {
  ContainerRegistrationKeys,
  MedusaError,
} from "@medusajs/framework/utils"
import type { MedusaContainer } from "@medusajs/framework/types"
import { ProductChangeActionType } from "@mercurjs/types"

export const getSellerOwnedProductIds = async (
  scope: MedusaContainer,
  sellerId: string
): Promise<string[]> => {
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)

  // `created_by` records whoever authored the change, and for a product created
  // through the vendor surface that is the MEMBER, not the seller. Matching the
  // seller id alone makes every product authored by a member unowned: all 50
  // products in this catalogue carry a `mem_` author, so a seller-only filter
  // locks sellers out of their own products entirely.
  const { data: members } = await query.graph({
    entity: "seller_member",
    fields: ["member_id"],
    filters: { seller_id: sellerId },
  })

  const authors = [
    sellerId,
    ...members.map(({ member_id }) => member_id).filter((id): id is string => !!id),
  ]

  const { data: actions } = await query.graph({
    entity: "product_change_action",
    fields: ["product_id"],
    filters: {
      action: ProductChangeActionType.PRODUCT_ADD,
      product_change: { created_by: authors },
    },
  })

  return actions
    .map(action => action.product_id)
}

/**
 * Product ids that are restricted (have at least one `product_seller` row) but
 * NOT assigned to this seller — i.e. restricted to other sellers, so they must
 * be hidden from this seller's product list.
 */
export const getProductIdsRestrictedFromSeller = async (
  scope: MedusaContainer,
  sellerId: string
): Promise<string[]> => {
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)

  const { data: links } = await query.graph({
    entity: "product_seller",
    fields: ["product_id", "seller_id"],
  })

  const assigned = new Set<string>()
  const restricted = new Set<string>()
  for (const link of links as {
    product_id: string | null
    seller_id: string | null
  }[]) {
    if (!link.product_id) {
      continue
    }
    restricted.add(link.product_id)
    if (link.seller_id === sellerId) {
      assigned.add(link.product_id)
    }
  }

  return Array.from(restricted).filter((id) => !assigned.has(id))
}

export const ensureSellerOwnsProduct = async (
  scope: MedusaContainer,
  sellerId: string,
  productIds: string[]
): Promise<void> => {
  if (!productIds.length) {
    return
  }

  const query = scope.resolve(ContainerRegistrationKeys.QUERY)

  // A seller may manage a product it is assigned to (product_seller eligibility)
  // OR a product it created (master-product authoring).
  const { data } = await query.graph({
    entity: "product_seller",
    fields: ["product_id"],
    filters: {
      seller_id: sellerId,
      product_id: productIds,
    },
  })

  const ownedProductIds = new Set<string | null>(
    data.map(({ product_id }) => product_id)
  )
  for (const id of await getSellerOwnedProductIds(scope, sellerId)) {
    ownedProductIds.add(id)
  }
  const missingProductId = productIds.find((id) => !ownedProductIds.has(id))

  if (missingProductId) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Product with id ${missingProductId} was not found`
    )
  }
}

/**
 * Variants are addressed by their own id, which carries no product scope — the
 * pairing has to be re-established before the product's ownership check means
 * anything for the variant being written.
 */
export const ensureSellerOwnsProductVariant = async (
  scope: MedusaContainer,
  sellerId: string,
  productId: string,
  variantId: string
): Promise<void> => {
  await ensureSellerOwnsProduct(scope, sellerId, [productId])

  const query = scope.resolve(ContainerRegistrationKeys.QUERY)

  const {
    data: [variant],
  } = await query.graph({
    entity: "variant",
    fields: ["id"],
    filters: { id: variantId, product_id: productId },
  })

  if (!variant) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Variant with id ${variantId} was not found`
    )
  }
}
