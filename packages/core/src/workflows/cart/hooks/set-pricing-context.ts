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

type HookContainer = Parameters<
  Parameters<typeof addToCartWorkflow.hooks.setPricingContext>[0]
>[1]["container"]

const collectFromCartItems = async (
  cartId: string,
  container: HookContainer,
): Promise<{ offerIds: string[]; currencyCode?: string }> => {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: rows } = await query.graph({
    entity: "cart",
    fields: ["id", "currency_code", "items.offer.id", "items.metadata"],
    filters: { id: cartId },
  })
  const cart = rows[0] as
    | {
        currency_code?: string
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
  return { offerIds: ids, currencyCode: cart?.currency_code }
}

/**
 * Offer prices live in the variant's SHARED price set, scoped by an `offer_id`
 * price rule (c38dc6b6), so coverage is per seller and there is no
 * variant-level fallback. An offer with no price row in the cart's currency
 * makes the resolver return no entry at all rather than a null amount, and
 * core-flows' prepare-variants-and-items step dereferences that missing entry
 * before reaching its own "do not have a price" guard — a TypeError, surfaced
 * as a 500. Refuse here instead, while the fault is still attributable to a
 * named offer. Refusing is the only correct outcome: no substitute price may be
 * invented for a seller who never set one.
 */
const assertPricedInCartCurrency = async (
  container: HookContainer,
  currencyCode: string | undefined,
  offerIds: string[],
): Promise<void> => {
  if (!currencyCode || !offerIds.length) {
    return
  }
  const knex = container.resolve<{
    raw: (
      sql: string,
      bindings: Record<string, unknown>,
    ) => Promise<{ rows?: Array<{ offer_id: string }> }>
  }>(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await knex.raw(
    `SELECT DISTINCT r.value AS offer_id
       FROM price p
       JOIN price_rule r ON r.price_id = p.id
      WHERE r.attribute = 'offer_id'
        AND r.value = ANY(:offers)
        AND lower(p.currency_code) = :currency
        AND p.deleted_at IS NULL
        AND r.deleted_at IS NULL`,
    { offers: offerIds, currency: currencyCode.toLowerCase() },
  )
  const priced = new Set((rows ?? []).map((row) => row.offer_id))
  const unpriced = offerIds.filter((id) => !priced.has(id))
  if (unpriced.length) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `Offers ${unpriced.join(", ")} do not have a price in ${currencyCode.toUpperCase()}`,
    )
  }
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
  await assertPricedInCartCurrency(
    container,
    (cart as { currency_code?: string } | undefined)?.currency_code,
    offerIds,
  )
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
      const { offerIds: fromCart } = await collectFromCartItems(
        cart.id,
        container,
      )
      for (const id of fromCart) {
        ids.add(id)
      }
    }
    if (!ids.size) {
      return new StepResponse({})
    }
    const offerIds = Array.from(ids)
    await assertPricedInCartCurrency(
      container,
      (cart as { currency_code?: string } | undefined)?.currency_code,
      offerIds,
    )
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
    let currencyCode: string | undefined
    if (cart_id) {
      const fromCart = await collectFromCartItems(cart_id, container)
      currencyCode = fromCart.currencyCode
      for (const id of fromCart.offerIds) {
        ids.add(id)
      }
    }
    if (!ids.size) {
      return new StepResponse({})
    }
    const offerIds = Array.from(ids)
    await assertPricedInCartCurrency(container, currencyCode, offerIds)
    const entitlements = await entitlementsFor(container, cart_id, offerIds)
    return new StepResponse(
      entitlements.length
        ? { offer_id: offerIds, price_proposal_id: entitlements }
        : { offer_id: offerIds },
    )
  },
)
