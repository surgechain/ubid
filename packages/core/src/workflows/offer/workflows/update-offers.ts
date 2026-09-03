import {
  createHook,
  createWorkflow,
  transform,
  WorkflowResponse,
  type Hook,
  type ReturnWorkflow,
} from "@medusajs/framework/workflows-sdk"
import {
  AdditionalData,
  LinkDefinition,
  PricingTypes,
} from "@medusajs/framework/types"
import {
  createRemoteLinkStep,
  dismissRemoteLinkStep,
  emitEventStep,
  updatePriceSetsStep,
  useQueryGraphStep,
} from "@medusajs/medusa/core-flows"
import { MedusaError, Modules } from "@medusajs/framework/utils"
import { UpdateOfferDTO, MercurModules, OfferDTO } from "@mercurjs/types"

import {
  loadPriceSetCompanionsStep,
  removeOfferPricesStep,
  updateOffersStep,
} from "../steps"
import { assertOfferPriceOwnership } from "../utils"
import { OfferWorkflowEvents } from "../../events"

export type UpdateOffersWorkflowInput = {
  offers: UpdateOfferDTO[]
} & AdditionalData

export type UpdateOffersWorkflowHooks = [
  Hook<"validate", { input: UpdateOffersWorkflowInput }, unknown>,
  Hook<
    "offersUpdated",
    {
      offers: OfferDTO[]
      additional_data: Record<string, unknown> | undefined
    },
    unknown
  >,
]

export const updateOffersWorkflowId = "update-offers"

export const updateOffersWorkflow: ReturnWorkflow<
  UpdateOffersWorkflowInput,
  OfferDTO[],
  UpdateOffersWorkflowHooks
> = createWorkflow(
  updateOffersWorkflowId,
  function (input: UpdateOffersWorkflowInput) {
    const validate = createHook("validate", { input })

    const rowUpdates = transform(input, ({ offers }) =>
      offers.map((o) => ({
        id: o.id,
        sku: o.sku,
        shipping_profile_id: o.shipping_profile_id,
        manage_inventory: o.manage_inventory,
        allow_backorder: o.allow_backorder,
        metadata: o.metadata,
      })),
    )

    const offers = updateOffersStep(rowUpdates)

    const offersWithPriceUpdates = transform({ input }, ({ input }) =>
      input.offers
        .filter((o) => Array.isArray(o.prices))
        .map((o) => o.id),
    )

    const { data: offerRows } = useQueryGraphStep({
      entity: "offer",
      fields: [
        "id",
        "variant_id",
        "product_variant.price_set.id",
        "prices.id",
        "prices.amount",
        "prices.currency_code",
        "prices.min_quantity",
        "prices.max_quantity",
        "prices.price_list_id",
        "prices.price_rules.attribute",
        "prices.price_rules.value",
      ],
      filters: { id: offersWithPriceUpdates },
    }).config({ name: "get-offer-prices" })

    /**
     * Every offer on a variant shares that variant's PriceSet, and
     * `updatePriceSets` replaces a set's prices wholesale: any price it is not
     * given back is deleted. Passing only the edited offer's prices therefore
     * destroyed every other seller's price on the same product — and any price
     * the set carries that no offer owns. The rest of the set is read here so
     * it can be handed back untouched.
     */
    const affectedPriceSetIds = transform({ offerRows }, ({ offerRows }) =>
      Array.from(
        new Set(
          (
            offerRows as Array<{
              product_variant?: { price_set?: { id?: string } | null } | null
            }>
          )
            .map((o) => o?.product_variant?.price_set?.id)
            .filter((id): id is string => !!id),
        ),
      ),
    )

    const priceSetCompanions = loadPriceSetCompanionsStep({
      price_set_ids: affectedPriceSetIds,
    })

    const pricingDiff = transform(
      { input, offerRows, priceSetCompanions },
      ({ input, offerRows, priceSetCompanions }) => {
        const offerById = new Map(
          (offerRows as Array<{
            id: string
            variant_id: string
            product_variant?: {
              price_set?: { id?: string } | null
            } | null
            prices?: Array<{ id: string }> | null
          }>).map((o) => [o.id, o]),
        )

        const priceSetUpserts: PricingTypes.UpsertPriceSetDTO[] = []
        const upsertsBySet = new Map<string, Array<PricingTypes.CreatePricesDTO & { id?: string }>>()
        const ownedBySet = new Map<string, Set<string>>()
        const companionPrices = new Map<string, Array<any>>()
        for (const price of (priceSetCompanions ?? []) as Array<any>) {
          if (!price?.id || !price?.price_set_id) {
            continue
          }
          const list = companionPrices.get(price.price_set_id) ?? []
          list.push(price)
          companionPrices.set(price.price_set_id, list)
        }
        const toRemoveIds: string[] = []
        const newPriceOwners: Array<{
          offer_id: string
          priceSetId: string
          newRowCount: number
        }> = []
        const removedLinks: LinkDefinition[] = []

        for (const offer of input.offers) {
          if (!Array.isArray(offer.prices)) {
            continue
          }
          const loaded = offerById.get(offer.id)
          if (!loaded) {
            throw new MedusaError(
              MedusaError.Types.NOT_FOUND,
              `Offer ${offer.id} was not found`,
            )
          }
          const priceSetId = loaded.product_variant?.price_set?.id
          if (!priceSetId) {
            throw new MedusaError(
              MedusaError.Types.INVALID_DATA,
              `Variant ${loaded.variant_id} has no PriceSet`,
            )
          }

          /**
           * A graph row for an offer that has no prices yields a nullish entry
           * rather than an empty list, and reading `.id` off it threw — so an
           * offer whose price was lost could never be given one back.
           *
           * Price-list prices are excluded deliberately. A negotiated price
           * (ADR-005) or a promotional price may be linked to the offer, but it
           * is not the seller's base price: counting it as "owned" here made a
           * routine base-price edit delete it, because an edit naturally does
           * not pass it back. Only base prices are owned by a base-price write.
           */
          const ownedIds = new Set(
            (
              (loaded.prices ?? []) as Array<
                { id: string; price_list_id?: string | null } | null | undefined
              >
            )
              .filter(
                (p): p is { id: string; price_list_id?: string | null } =>
                  !!p?.id && !p.price_list_id,
              )
              .map((p) => p.id),
          )
          const incomingIds = offer.prices
            .map((p) => p.id)
            .filter((id): id is string => !!id)

          assertOfferPriceOwnership({
            offer_id: offer.id,
            price_ids: incomingIds,
            owned_price_ids: ownedIds,
          })

          const keepIds = new Set(incomingIds)
          for (const ownedId of ownedIds) {
            if (!keepIds.has(ownedId)) {
              toRemoveIds.push(ownedId)
              removedLinks.push({
                [MercurModules.OFFER]: { offer_id: offer.id },
                [Modules.PRICING]: { price_id: ownedId },
              })
            }
          }

          const upsertPrices: Array<
            PricingTypes.CreatePricesDTO & { id?: string }
          > = offer.prices.map((p) => {
            const base: PricingTypes.CreatePricesDTO & { id?: string } = {
              amount: p.amount,
              currency_code: p.currency_code,
              rules: { ...(p.rules ?? {}), offer_id: offer.id },
            }
            if (p.id) {
              base.id = p.id
            }
            if (p.min_quantity !== undefined && p.min_quantity !== null) {
              base.min_quantity = p.min_quantity
            }
            if (p.max_quantity !== undefined && p.max_quantity !== null) {
              base.max_quantity = p.max_quantity
            }
            return base
          })

          const newRowCount = offer.prices.filter((p) => !p.id).length

          const ownForSet = upsertsBySet.get(priceSetId) ?? []
          ownForSet.push(...upsertPrices)
          upsertsBySet.set(priceSetId, ownForSet)

          const ownedForSet = ownedBySet.get(priceSetId) ?? new Set<string>()
          for (const ownedId of ownedIds) {
            ownedForSet.add(ownedId)
          }
          ownedBySet.set(priceSetId, ownedForSet)

          if (newRowCount > 0) {
            newPriceOwners.push({
              offer_id: offer.id,
              priceSetId,
              newRowCount,
            })
          }
        }

        for (const [priceSetId, own] of upsertsBySet) {
          const owned = ownedBySet.get(priceSetId) ?? new Set<string>()
          const preserved = (companionPrices.get(priceSetId) ?? [])
            .filter((price) => price?.id && !owned.has(price.id))
            .map((price) => {
              /**
               * The rules are handed back with the price, not omitted.
               *
               * Omitting them looked safer — the pricing module only rewrites
               * rules when rules are supplied — but a price with no rules is
               * indistinguishable from any other price of the same currency in
               * the same set, and the module then dropped one of them. That
               * silently destroyed another seller's price even though its id
               * was in the payload. Restating each price's own `offer_id` rule
               * keeps every price identifiable.
               */
              const kept: PricingTypes.CreatePricesDTO & { id?: string } = {
                id: price.id,
                amount: Number(price.amount),
                currency_code: price.currency_code,
                rules: (price.rules ?? {}) as Record<string, string>,
              }
              if (price.min_quantity !== undefined && price.min_quantity !== null) {
                kept.min_quantity = price.min_quantity
              }
              if (price.max_quantity !== undefined && price.max_quantity !== null) {
                kept.max_quantity = price.max_quantity
              }
              return kept
            })

          priceSetUpserts.push({
            id: priceSetId,
            prices: [...preserved, ...own],
          })
        }

        return {
          price_sets: priceSetUpserts,
          toRemoveIds,
          newPriceOwners,
          removedLinks,
        }
      },
    )

    const priceSetsPayload = transform(
      { pricingDiff },
      ({ pricingDiff }) => ({ price_sets: pricingDiff.price_sets }),
    )

    const upsertedPriceSets = updatePriceSetsStep(priceSetsPayload)

    const toRemoveIds = transform(
      { pricingDiff },
      ({ pricingDiff }) => pricingDiff.toRemoveIds,
    )
    removeOfferPricesStep(toRemoveIds)

    const removedLinks = transform(
      { pricingDiff },
      ({ pricingDiff }) => pricingDiff.removedLinks,
    )
    dismissRemoteLinkStep(removedLinks).config({
      name: "dismiss-removed-offer-price-links",
    })

    const newLinks = transform(
      { pricingDiff, upsertedPriceSets },
      ({ pricingDiff, upsertedPriceSets }) => {
        if (!pricingDiff.newPriceOwners.length) {
          return [] as LinkDefinition[]
        }
        const priceSetById = new Map(
          (upsertedPriceSets ?? []).map((ps) => [ps.id, ps]),
        )
        const links: LinkDefinition[] = []

        for (const owner of pricingDiff.newPriceOwners) {
          const set = priceSetById.get(owner.priceSetId)
          if (!set) continue
          const matchingPrices = (set.prices ?? []).filter((price) => {
            const rules = (price as { price_rules?: Array<{
              attribute: string
              value: string
            }> }).price_rules ?? []
            return rules.some(
              (r) => r.attribute === "offer_id" && r.value === owner.offer_id,
            )
          })

          for (const price of matchingPrices) {
            links.push({
              [MercurModules.OFFER]: { offer_id: owner.offer_id },
              [Modules.PRICING]: { price_id: price.id },
            })
          }
        }
        return links
      },
    )

    createRemoteLinkStep(newLinks).config({
      name: "create-new-offer-price-links",
    })

    const eventData = transform({ offers }, ({ offers }) =>
      offers.map((o) => ({ id: o.id, product_id: o.product_id })),
    )

    emitEventStep({
      eventName: OfferWorkflowEvents.UPDATED,
      data: eventData,
    })

    const offersUpdated = createHook("offersUpdated", {
      offers,
      additional_data: input.additional_data,
    })

    return new WorkflowResponse(offers, {
      hooks: [validate, offersUpdated],
    })
  },
)
