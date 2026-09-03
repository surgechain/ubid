import {
  ContainerRegistrationKeys,
  MedusaError,
} from "@medusajs/framework/utils"
import { StepResponse } from "@medusajs/framework/workflows-sdk"
import {
  addToCartWorkflow,
  refreshCartItemsWorkflow,
  updateLineItemInCartWorkflow,
} from "@medusajs/medusa/core-flows"

const readOfferIdFromItem = (
  item: { offer_id?: unknown; metadata?: Record<string, unknown> | null } | null
    | undefined,
): string | undefined => {
  if (typeof item?.offer_id === "string" && item.offer_id.length > 0) {
    return item.offer_id
  }
  const metaOfferId = item?.metadata?.offer_id
  if (typeof metaOfferId === "string" && metaOfferId.length > 0) {
    return metaOfferId
  }
  return undefined
}

const collectFromInputItems = (
  items:
    | Array<{
        offer_id?: unknown
        metadata?: Record<string, unknown> | null
      }>
    | undefined,
): string[] => {
  if (!items?.length) return []
  const ids: string[] = []
  for (const item of items) {
    const id = readOfferIdFromItem(item)
    if (id) ids.push(id)
  }
  return ids
}

const collectFromCartItems = async (
  cartId: string,
  container: Parameters<
    Parameters<typeof addToCartWorkflow.hooks.setPricingContext>[0]
  >[1]["container"],
): Promise<string[]> => {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: rows } = await query.graph({
    entity: "cart",
    fields: ["id", "items.offer.id", "items.metadata"],
    filters: { id: cartId },
  })
  const cart = rows[0] as
    | {
        items?: Array<{
          offer?: { id?: string } | null
          metadata?: Record<string, unknown> | null
        }>
      }
    | undefined
  const ids: string[] = []
  for (const item of cart?.items ?? []) {
    if (item.offer?.id) {
      ids.push(item.offer.id)
      continue
    }
    const fromMeta = readOfferIdFromItem(item)
    if (fromMeta) ids.push(fromMeta)
  }
  return ids
}


/**
 * A negotiated price (ADR-005 PriceProposal) is invisible unless the pricing
 * context carries the proposal id, and the SERVER is the only thing that may put
 * it there — the browser never sends it and could not forge it usefully.
 *
 * Verified per request, all of it, before the id is added: the proposal is
 * ACCEPTED; it belongs to this cart's own customer; it targets one of the offers
 * being priced; it has not expired; it has not already been consumed by an
 * order; its listing still exists; and the cart is not asking for more units
 * than were negotiated.
 *
 * Wrapped in a try/catch on purpose: a deployment without the price-proposal
 * tables must price normally, not fail every cart in the marketplace.
 */
const entitlementsFor = async (
  container: any,
  cartId: string | undefined,
  offerIds: string[],
): Promise<string[]> => {
  if (!cartId || !offerIds.length) {
    return []
  }
  try {
    const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const { rows } = await knex.raw(
      `SELECT p.id
         FROM ubid_price_proposal p
         JOIN cart c ON c.id = :cart AND c.customer_id = p.customer_id
         JOIN offer o ON o.id = p.offer_id AND o.deleted_at IS NULL
        WHERE p.status = 'ACCEPTED'
          AND p.order_id IS NULL
          AND p.offer_id = ANY(:offers)
          AND (p.entitlement_expires_at IS NULL OR p.entitlement_expires_at > now())
          AND NOT EXISTS (
                SELECT 1
                  FROM cart_line_item cli
                  JOIN cart_line_item_offer_offer l
                    ON l.line_item_id = cli.id AND l.offer_id = p.offer_id
                 WHERE cli.cart_id = c.id
                   AND cli.deleted_at IS NULL
                   AND cli.quantity > p.quantity)`,
      { cart: cartId, offers: offerIds },
    )
    return (rows ?? []).map((r: any) => r.id as string)
  } catch {
    return []
  }
}

addToCartWorkflow.hooks.setPricingContext(async ({ cart, items }, { container }) => {
  const ids = new Set<string>()
  for (const id of collectFromInputItems(items)) ids.add(id)
  for (const item of (cart?.items ?? []) as Array<{
    offer?: { id?: string } | null
  }>) {
    if (item.offer?.id) ids.add(item.offer.id)
  }
  if (!ids.size) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Every cart line item must resolve to an offer_id",
    )
  }
  const offerIds = Array.from(ids)
  const entitlements = await entitlementsFor(container, cart?.id, offerIds)
  return new StepResponse(
    entitlements.length
      ? { offer_id: offerIds, price_proposal_id: entitlements }
      : { offer_id: offerIds },
  )
})

updateLineItemInCartWorkflow.hooks.setPricingContext(
  async ({ cart, item }, { container }) => {
    const ids = new Set<string>()
    for (const cartItem of (cart?.items ?? []) as Array<{
      id: string
      offer?: { id?: string } | null
    }>) {
      if (cartItem.offer?.id) ids.add(cartItem.offer.id)
    }
    const updatedOffer = (item as { offer?: { id?: string } } | null)?.offer
      ?.id
    if (updatedOffer) ids.add(updatedOffer)

    if (!ids.size && cart?.id) {
      for (const id of await collectFromCartItems(cart.id, container)) {
        ids.add(id)
      }
    }
    if (!ids.size) {
      return new StepResponse({})
    }
    const offerIds = Array.from(ids)
    const entitlements = await entitlementsFor(container, cart?.id, offerIds)
    return new StepResponse(
      entitlements.length
        ? { offer_id: offerIds, price_proposal_id: entitlements }
        : { offer_id: offerIds },
    )
  },
)

refreshCartItemsWorkflow.hooks.setPricingContext(
  async ({ cart_id, items }, { container }) => {
    const ids = new Set<string>()
    for (const id of collectFromInputItems(items)) ids.add(id)
    if (cart_id) {
      for (const id of await collectFromCartItems(cart_id, container)) {
        ids.add(id)
      }
    }
    if (!ids.size) {
      return new StepResponse({})
    }
    const offerIds = Array.from(ids)
    const entitlements = await entitlementsFor(container, cart_id, offerIds)
    return new StepResponse(
      entitlements.length
        ? { offer_id: offerIds, price_proposal_id: entitlements }
        : { offer_id: offerIds },
    )
  },
)
