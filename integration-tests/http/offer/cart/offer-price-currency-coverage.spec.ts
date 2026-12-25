/**
 * F-27 · An offer with no price in the cart's currency must be REFUSED.
 *
 * Offer prices live in the variant's shared price set, scoped by an `offer_id`
 * price rule, so price coverage is per seller and there is no variant-level
 * fallback. When a seller never set a price in the cart's currency the price
 * resolver returns no entry at all, and core-flows' prepare-variants step
 * dereferences that missing entry before reaching its own "do not have a price"
 * guard — a TypeError surfaced to the storefront as a 500.
 *
 * The marketplace must refuse, not repair: no substitute price, no currency
 * fallback, no conversion. The positive control below is what keeps this suite
 * honest — a sibling offer on the SAME variant that does carry a price in the
 * cart currency still adds, at exactly the amount its seller set.
 */

import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import {
  IRegionModuleService,
  ISalesChannelModuleService,
  MedusaContainer,
} from "@medusajs/framework/types"
import { Modules } from "@medusajs/framework/utils"

import { createSellerUser } from "../../../helpers/create-seller-user"
import { createVendorProduct } from "../../../helpers/create-product"
import {
  generatePublishableKey,
  generateStoreHeaders,
} from "../../../helpers/create-admin-user"

jest.setTimeout(180000)

const USD_AMOUNT = 4200
const PHP_AMOUNT = 250000

type OfferPrice = { amount: number; currency_code: string }

medusaIntegrationTestRunner({
  testSuite: ({ getContainer, api }) => {
    describe("Store - offer price coverage in the cart currency (F-27)", () => {
      let appContainer: MedusaContainer
      let storeHeaders: ReturnType<typeof generateStoreHeaders>
      let usdRegionId: string
      let phpRegionId: string
      let salesChannelId: string
      let variantId: string
      /** Priced in both USD and PHP. */
      let coveredOfferId: string
      /** Priced in USD only — the F-27 trigger. */
      let uncoveredOfferId: string

      let counter = 0

      const seedSeller = async (label: string) => {
        const tag = `${label}-${++counter}`
        const { headers, seller } = await createSellerUser(appContainer, {
          email: `f27-${tag}@test.com`,
          name: `F27 Seller ${tag}`,
        })

        const stockLocation = (
          await api.post(
            `/vendor/stock-locations`,
            { name: `F27 WH ${tag}` },
            headers
          )
        ).data.stock_location

        await api.post(
          `/vendor/stock-locations/${stockLocation.id}/sales-channels`,
          { add: [salesChannelId] },
          headers
        )

        const shippingProfileId = (
          await api.post(
            `/vendor/shipping-profiles`,
            { name: `F27 SP ${tag}`, type: "default" },
            headers
          )
        ).data.shipping_profile.id as string

        return {
          tag,
          headers,
          sellerId: seller.id as string,
          stockLocationId: stockLocation.id as string,
          shippingProfileId,
        }
      }

      const createOffer = async (
        seller: Awaited<ReturnType<typeof seedSeller>>,
        prices: OfferPrice[]
      ): Promise<string> => {
        const res = await api.post(
          `/vendor/offers`,
          {
            sku: `F27-OFFER-${seller.tag}`,
            variant_id: variantId,
            shipping_profile_id: seller.shippingProfileId,
            inventory_items: [
              {
                title: `F27 Inv ${seller.tag}`,
                required_quantity: 1,
                stock_levels: [
                  {
                    location_id: seller.stockLocationId,
                    stocked_quantity: 50,
                  },
                ],
              },
            ],
            prices,
          },
          seller.headers
        )
        return res.data.offer.id as string
      }

      const createCart = async (regionId: string, currencyCode: string) => {
        const res = await api.post(
          `/store/carts`,
          {
            region_id: regionId,
            sales_channel_id: salesChannelId,
            currency_code: currencyCode,
          },
          storeHeaders
        )
        return res.data.cart
      }

      const addLineItem = (cartId: string, offerId: string) =>
        api
          .post(
            `/store/carts/${cartId}/line-items`,
            { offer_id: offerId, quantity: 1 },
            storeHeaders
          )
          .catch((e) => e.response)

      beforeAll(async () => {
        appContainer = getContainer()
      })

      beforeEach(async () => {
        const salesChannelModule =
          appContainer.resolve<ISalesChannelModuleService>(
            Modules.SALES_CHANNEL
          )
        salesChannelId = (
          await salesChannelModule.createSalesChannels({
            name: `F27 Channel ${++counter}`,
          })
        ).id

        const regionModule = appContainer.resolve<IRegionModuleService>(
          Modules.REGION
        )
        usdRegionId = (
          await regionModule.createRegions({
            name: "F27 United States",
            currency_code: "usd",
            countries: ["us"],
          })
        ).id
        phpRegionId = (
          await regionModule.createRegions({
            name: "F27 Philippines",
            currency_code: "php",
            countries: ["ph"],
          })
        ).id

        const apiKey = await generatePublishableKey(appContainer)
        storeHeaders = generateStoreHeaders({ publishableKey: apiKey })

        const covered = await seedSeller("covered")
        const uncovered = await seedSeller("uncovered")

        const product = await createVendorProduct(api, covered.headers, {
          title: `F27 Shared Product ${counter}`,
          sku: `F27-V-${counter}`,
        })
        variantId = product.variants[0].id

        await api.post(
          `/vendor/sales-channels/${salesChannelId}/products`,
          { add: [product.id] },
          covered.headers
        )

        coveredOfferId = await createOffer(covered, [
          { amount: USD_AMOUNT, currency_code: "usd" },
          { amount: PHP_AMOUNT, currency_code: "php" },
        ])
        uncoveredOfferId = await createOffer(uncovered, [
          { amount: USD_AMOUNT, currency_code: "usd" },
        ])
      })

      describe("POST /store/carts/:id/line-items", () => {
        it("refuses an offer with no price in the cart currency with 400, naming the offer", async () => {
          const cart = await createCart(phpRegionId, "php")

          const response = await addLineItem(cart.id, uncoveredOfferId)

          expect(response.status).toEqual(400)
          expect(response.data.message).toContain(uncoveredOfferId)
          expect(response.data.message).toContain("do not have a price")
          expect(response.data.message).toContain("PHP")

          // Nothing was priced into the cart on the way out.
          const after = (
            await api.get(`/store/carts/${cart.id}`, storeHeaders)
          ).data.cart
          expect(after.items ?? []).toHaveLength(0)
        })

        it("POSITIVE CONTROL - a sibling offer on the same variant with a price in that currency still adds, at that amount", async () => {
          const cart = await createCart(phpRegionId, "php")

          const response = await addLineItem(cart.id, coveredOfferId)

          expect(response.status).toEqual(200)
          const items = response.data.cart.items
          expect(items).toHaveLength(1)
          expect(items[0].variant_id).toEqual(variantId)
          expect(items[0].unit_price).toEqual(PHP_AMOUNT)
        })
      })

      describe("POST /store/carts/:id (region switch)", () => {
        it("refuses the switch with 400 instead of 500 when a cart item has no price in the new currency", async () => {
          const cart = await createCart(usdRegionId, "usd")

          const added = await addLineItem(cart.id, uncoveredOfferId)
          expect(added.status).toEqual(200)
          expect(added.data.cart.items[0].unit_price).toEqual(USD_AMOUNT)

          const response = await api
            .post(
              `/store/carts/${cart.id}`,
              { region_id: phpRegionId },
              storeHeaders
            )
            .catch((e) => e.response)

          expect(response.status).toEqual(400)
          expect(response.data.message).toContain(uncoveredOfferId)
          expect(response.data.message).toContain("PHP")

          // The buyer's cart is refused, not wedged: it is still readable and
          // still priced in the currency it was already in.
          const after = (
            await api.get(`/store/carts/${cart.id}`, storeHeaders)
          ).data.cart
          expect(after.currency_code).toEqual("usd")
          expect(after.items).toHaveLength(1)
        })

        it("allows the switch when every cart item is priced in the new currency", async () => {
          const cart = await createCart(usdRegionId, "usd")

          const added = await addLineItem(cart.id, coveredOfferId)
          expect(added.status).toEqual(200)

          const response = await api.post(
            `/store/carts/${cart.id}`,
            { region_id: phpRegionId },
            storeHeaders
          )

          expect(response.status).toEqual(200)
          expect(response.data.cart.currency_code).toEqual("php")
          expect(response.data.cart.items[0].unit_price).toEqual(PHP_AMOUNT)
        })
      })
    })
  },
})
