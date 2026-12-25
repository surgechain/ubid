import {
  ContainerRegistrationKeys,
  MedusaError,
} from "@medusajs/framework/utils"
import type { MedusaContainer } from "@medusajs/framework/types"
import { ProductChangeActionType } from "@mercurjs/types"

/**
 * Two different questions about a (seller, master product) pair, deliberately
 * kept apart because conflating them hands the sell allowlist a veto over
 * everybody else's catalogue:
 *
 * - **Authorship** — "did this store create this product?" Answered by the
 *   `PRODUCT_ADD` change stamped with the seller id
 *   (`getSellerOwnedProductIds`). At most one store authors a product.
 * - **Eligibility** — "may this store sell this product?" Answered by a
 *   `product_seller` row, which `docs/PRODUCT.md` defines as *an allowlist
 *   controlling which sellers may sell which products* over a single shared
 *   catalogue. MANY stores can be allowlisted on the same product.
 *
 * Eligibility is not authorship. A write that changes the master product record
 * itself — deleting it, adding or removing variants, rewriting its attributes,
 * editing its title/handle/status — changes the row every other allowlisted
 * store sells against, and on a `draft` product the delete auto-confirms into
 * an immediate hard delete with no operator review at all. Those branches
 * therefore ask `ensureSellerAuthoredProduct` / `ensureSellerAuthoredProductVariant`.
 *
 * `ensureSellerMaySellProduct` (historically `ensureSellerOwnsProduct`) stays
 * available for the non-destructive branches that only attach a product the
 * caller is entitled to sell to one of the caller's OWN containers — a sales
 * channel, a collection, a category. Those leave the product record untouched.
 */
export type ProductAccessKind = "authorship" | "eligibility"

export const getSellerOwnedProductIds = async (
  scope: MedusaContainer,
  sellerId: string,
  productIds?: string[]
): Promise<string[]> => {
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)

  // Ownership is the STORE, never the person. `POST /vendor/products` stamps
  // created_by with the seller id, so matching the seller is correct; an
  // earlier attempt to also count the seller's members was wrong twice over —
  // it misread the seed script's member-id authorship as the normal flow, and
  // because one member may belong to several stores, it would have let a
  // member joining a second store carry write access to the first store's
  // products. The seeded rows are repaired by migration instead.
  //
  // `productIds` narrows the query to the ids actually being authorized. Apart
  // from being cheaper, it keeps the result inside one page: an unnarrowed
  // read of a large catalogue can be truncated by the default page size, which
  // would silently drop a genuine author's own product id and 404 them out of
  // their own catalogue.
  const { data: actions } = await query.graph({
    entity: "product_change_action",
    fields: ["product_id"],
    filters: {
      action: ProductChangeActionType.PRODUCT_ADD,
      product_change: { created_by: sellerId },
      ...(productIds?.length ? { product_id: productIds } : {}),
    },
  })

  return actions
    .map(action => action.product_id)
}

/**
 * Product ids this seller is *allowlisted to sell* (`product_seller`), limited
 * to the ids being authorized. Says nothing about who authored them.
 */
const getSellerEligibleProductIds = async (
  scope: MedusaContainer,
  sellerId: string,
  productIds: string[]
): Promise<Array<string | null>> => {
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)

  const { data } = await query.graph({
    entity: "product_seller",
    fields: ["product_id"],
    filters: {
      seller_id: sellerId,
      product_id: productIds,
    },
  })

  return data.map(({ product_id }) => product_id)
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

const assertSellerProductAccess = async (
  scope: MedusaContainer,
  sellerId: string,
  productIds: string[],
  kind: ProductAccessKind
): Promise<void> => {
  if (!productIds.length) {
    return
  }

  const accessibleProductIds = new Set<string | null>(
    await getSellerOwnedProductIds(scope, sellerId, productIds)
  )

  if (kind === "eligibility") {
    for (const id of await getSellerEligibleProductIds(
      scope,
      sellerId,
      productIds
    )) {
      accessibleProductIds.add(id)
    }
  }

  const missingProductId = productIds.find(
    (id) => !accessibleProductIds.has(id)
  )

  if (missingProductId) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Product with id ${missingProductId} was not found`
    )
  }
}

/**
 * AUTHORSHIP gate — for writes that change the shared master product record.
 * Being allowlisted to sell a product does NOT pass this check.
 */
export const ensureSellerAuthoredProduct = async (
  scope: MedusaContainer,
  sellerId: string,
  productIds: string[]
): Promise<void> =>
  assertSellerProductAccess(scope, sellerId, productIds, "authorship")

/**
 * ELIGIBILITY gate — passes for the author OR any seller allowlisted to sell
 * the product. Only for non-destructive branches that attach a sellable
 * product to one of the caller's own containers (sales channel, collection,
 * category) and leave the product record alone.
 */
export const ensureSellerMaySellProduct = async (
  scope: MedusaContainer,
  sellerId: string,
  productIds: string[]
): Promise<void> =>
  assertSellerProductAccess(scope, sellerId, productIds, "eligibility")

/**
 * @deprecated Misleadingly named: this is the ELIGIBILITY gate, not ownership.
 * Prefer `ensureSellerMaySellProduct`, or `ensureSellerAuthoredProduct` when
 * the branch writes to the product record.
 */
export const ensureSellerOwnsProduct = ensureSellerMaySellProduct

/**
 * Variants are addressed by their own id, which carries no product scope — the
 * pairing has to be re-established before the product's authorship check means
 * anything for the variant being written. Every vendor variant write mutates
 * the shared master product, so this is an AUTHORSHIP gate.
 */
export const ensureSellerAuthoredProductVariant = async (
  scope: MedusaContainer,
  sellerId: string,
  productId: string,
  variantId: string
): Promise<void> => {
  await ensureSellerAuthoredProduct(scope, sellerId, [productId])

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
