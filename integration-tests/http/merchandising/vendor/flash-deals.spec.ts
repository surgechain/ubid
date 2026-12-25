/**
 * C-9 · the seller write path, reached through the real HTTP surface.
 *
 * The unit spec beside `lib/ubid-merchandising/flash-deals.ts` proves the
 * mechanic against a scratch database. This one proves the thing only a real
 * server can: that a seller's own credentials reach their own offer and
 * nothing else, that every refusal survives the route layer with a usable
 * status code, and that what the vendor route writes is immediately the price
 * `GET /store/ubid/prices` serves to a buyer.
 *
 * 🔑 The headline assertion is the cross-seller one. Two sellers list the same
 * master product; one runs a deal; the other's price must not move, and
 * neither may touch the other's deal.
 */

import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import type {
  IRegionModuleService,
  ISalesChannelModuleService,
  MedusaContainer,
} from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { MercurModules, SellerStatus } from "@mercurjs/types"

import { createSellerUser } from "../../../helpers/create-seller-user"
import {
  assignProductsToSeller,
  createVendorProduct,
} from "../../../helpers/create-product"
import {
  generatePublishableKey,
  generateStoreHeaders,
} from "../../../helpers/create-admin-user"

jest.setTimeout(300000)

const CURRENCY = "php"

type Row = Record<string, string | number | null>
type Knexish = {
  raw: (sql: string, binds?: Record<string, unknown>) => Promise<{ rows: Row[] }>
}

const hourFromNow = (hours: number) =>
  new Date(Date.now() + hours * 3600000).toISOString()

medusaIntegrationTestRunner({
  testSuite: ({ getContainer, api }) => {
    describe("POST /vendor/flash-deals — a seller's time-boxed price", () => {
      let appContainer: MedusaContainer
      let knex: Knexish
      let storeHeaders: { headers: Record<string, string> }
      let salesChannel: { id: string }
      let seq = 0

      const approve = async (sellerId: string) => {
        const sellerModule = appContainer.resolve<{
          updateSellers: (input: { id: string; status: string }) => Promise<unknown>
        }>(MercurModules.SELLER)
        await sellerModule.updateSellers({ id: sellerId, status: SellerStatus.OPEN })
      }

      /** A seller with one offer priced in PHP, optionally on an existing product. */
      const seedOffer = async (opts: {
        label: string
        amount: number
        productId?: string
        variantId?: string
      }) => {
        const tag = `${opts.label}${++seq}${Date.now()}`
        const result = await createSellerUser(appContainer, {
          email: `c9-${tag.toLowerCase()}@example.test`,
          name: `TESTFIXTURE-C9 ${opts.label}`,
        })
        const sellerId = result.seller.id as string
        await approve(sellerId)
        const headers = result.headers

        const stockLocation = (
          await api.post(`/vendor/stock-locations`, { name: `WH${tag}` }, headers)
        ).data.stock_location
        await api.post(
          `/vendor/stock-locations/${stockLocation.id}/sales-channels`,
          { add: [salesChannel.id] },
          headers
        )

        let productId = opts.productId
        let variantId = opts.variantId
        if (!productId || !variantId) {
          const product = await createVendorProduct(api, headers, {
            title: `C9Prod${tag}`,
            sku: `C9V${tag}`,
          })
          await api.post(
            `/vendor/sales-channels/${salesChannel.id}/products`,
            { add: [product.id] },
            headers
          )
          await assignProductsToSeller(appContainer, sellerId, [product.id])
          productId = product.id
          variantId = product.variants[0].id
        } else {
          await assignProductsToSeller(appContainer, sellerId, [productId])
        }

        const shippingProfile = (
          await api.post(
            `/vendor/shipping-profiles`,
            { name: `SP${tag}`, type: "default" },
            headers
          )
        ).data.shipping_profile

        const offer = (
          await api.post(
            `/vendor/offers`,
            {
              sku: `C9OF${tag}`,
              variant_id: variantId,
              shipping_profile_id: shippingProfile.id,
              inventory_items: [
                {
                  title: `Inv${tag}`,
                  required_quantity: 1,
                  stock_levels: [
                    { location_id: stockLocation.id, stocked_quantity: 10 },
                  ],
                },
              ],
              prices: [{ amount: opts.amount, currency_code: CURRENCY }],
            },
            headers
          )
        ).data.offer

        return { sellerId, headers, offerId: offer.id as string, productId, variantId }
      }

      const openDeal = (offerId: string, amount_minor: number) => ({
        offer_id: offerId,
        currency_code: CURRENCY,
        amount_minor,
        starts_at: hourFromNow(-0.01),
        ends_at: hourFromNow(2),
      })

      const publicPrice = async (offerId: string) => {
        const response = await api.get(
          `/store/ubid/prices?offer_id=${offerId}&currency_code=${CURRENCY}`,
          storeHeaders
        )
        expect(response.status).toEqual(200)
        return response.data.prices[0]
      }

      beforeAll(async () => {
        appContainer = getContainer()
        knex = appContainer.resolve<Knexish>(ContainerRegistrationKeys.PG_CONNECTION)

        // uBid's SQL migrations are not part of Medusa's migration run.
        const fs = require("fs")
        const path = require("path")
        await knex.raw(
          fs.readFileSync(
            path.join(__dirname, "../../../../ops/migrations/2026-09-04-ubid-price-history.sql"),
            "utf8"
          )
        )

        const scModule = appContainer.resolve<ISalesChannelModuleService>(
          Modules.SALES_CHANNEL
        )
        salesChannel = await scModule.createSalesChannels({ name: "C9 Channel" })

        const regionModule = appContainer.resolve<IRegionModuleService>(Modules.REGION)
        await regionModule.createRegions({
          name: "C9 Philippines",
          currency_code: CURRENCY,
          countries: ["ph"],
        })

        const apiKey = await generatePublishableKey(appContainer)
        storeHeaders = generateStoreHeaders({ publishableKey: apiKey })
        const link = appContainer.resolve(ContainerRegistrationKeys.LINK)
        await link.create({
          [Modules.API_KEY]: { publishable_key_id: apiKey.id },
          [Modules.SALES_CHANNEL]: { sales_channel_id: salesChannel.id },
        })
      })

      describe("🔑 the positive control", () => {
        it("publishes a deal the buyer surface immediately serves", async () => {
          const seller = await seedOffer({ label: "LIVE", amount: 2000 })

          const created = await api.post(
            `/vendor/flash-deals`,
            { ...openDeal(seller.offerId, 150000), title: "Payday sale" },
            seller.headers
          )
          expect(created.status).toEqual(201)
          expect(created.data.flash_deal.amount_minor).toEqual(150000)
          expect(created.data.flash_deal.base_amount_minor).toEqual(200000)
          expect(created.data.flash_deal.status).toEqual("active")

          const price = await publicPrice(seller.offerId)
          expect(price.source).toEqual("PROMOTION")
          expect(price.amount_minor).toEqual(150000)
          expect(price.price_list_id).toEqual(created.data.flash_deal.price_list_id)
          expect(price.ends_at).toBeTruthy()

          // 🔑 Zero list rules: what separates a public deal from an entitlement.
          const { rows } = await knex.raw(
            `SELECT count(*)::int c FROM price_list_rule
              WHERE price_list_id = :l AND deleted_at IS NULL`,
            { l: created.data.flash_deal.price_list_id }
          )
          expect(rows[0].c).toEqual(0)
        })

        it("lists, lowers and ends the seller's own deal", async () => {
          const seller = await seedOffer({ label: "LIFECYCLE", amount: 2000 })
          const dealId = (
            await api.post(
              `/vendor/flash-deals`,
              openDeal(seller.offerId, 180000),
              seller.headers
            )
          ).data.flash_deal.price_list_id

          const listed = await api.get(`/vendor/flash-deals`, seller.headers)
          expect(listed.status).toEqual(200)
          expect(listed.data.server_now).toBeTruthy()
          expect(
            listed.data.flash_deals.find(
              (d: { price_list_id: string }) => d.price_list_id === dealId
            ).live
          ).toBe(true)

          const lowered = await api.post(
            `/vendor/flash-deals/${dealId}`,
            { amount_minor: 120000 },
            seller.headers
          )
          expect(lowered.status).toEqual(200)
          expect((await publicPrice(seller.offerId)).amount_minor).toEqual(120000)

          const ended = await api.delete(`/vendor/flash-deals/${dealId}`, seller.headers)
          expect(ended.status).toEqual(200)
          expect(ended.data.flash_deal.status).toEqual("draft")

          const after = await publicPrice(seller.offerId)
          expect(after.source).toEqual("BASE")
          expect(after.amount_minor).toEqual(200000)
        })
      })

      describe("🔑 seller isolation on a shared master product", () => {
        it("one seller's deal leaves the other seller's price untouched", async () => {
          const a = await seedOffer({ label: "SHAREDA", amount: 2000 })
          const b = await seedOffer({
            label: "SHAREDB",
            amount: 2400,
            productId: a.productId,
            variantId: a.variantId,
          })

          await api.post(`/vendor/flash-deals`, openDeal(a.offerId, 100000), a.headers)

          const priceA = await publicPrice(a.offerId)
          const priceB = await publicPrice(b.offerId)
          expect(priceA.source).toEqual("PROMOTION")
          expect(priceA.amount_minor).toEqual(100000)
          expect(priceB.source).toEqual("BASE")
          expect(priceB.amount_minor).toEqual(240000)
        })

        it("refuses a deal on another seller's offer as NOT FOUND", async () => {
          const a = await seedOffer({ label: "OWNA", amount: 2000 })
          const b = await seedOffer({
            label: "OWNB",
            amount: 2400,
            productId: a.productId,
            variantId: a.variantId,
          })

          const refused = await api
            .post(`/vendor/flash-deals`, openDeal(a.offerId, 50000), b.headers)
            .catch((e: { response: { status: number; data: { message: string } } }) => e.response)
          expect(refused.status).toEqual(404)
          expect(refused.data.message).toMatch(/listing not found/)

          expect((await publicPrice(a.offerId)).source).toEqual("BASE")
        })

        it("refuses to edit or end another seller's deal", async () => {
          const a = await seedOffer({ label: "EDITA", amount: 2000 })
          const b = await seedOffer({
            label: "EDITB",
            amount: 2400,
            productId: a.productId,
            variantId: a.variantId,
          })
          const dealId = (
            await api.post(`/vendor/flash-deals`, openDeal(a.offerId, 150000), a.headers)
          ).data.flash_deal.price_list_id

          const edited = await api
            .post(`/vendor/flash-deals/${dealId}`, { amount_minor: 100 }, b.headers)
            .catch((e: { response: { status: number } }) => e.response)
          expect(edited.status).toEqual(404)

          const ended = await api
            .delete(`/vendor/flash-deals/${dealId}`, b.headers)
            .catch((e: { response: { status: number } }) => e.response)
          expect(ended.status).toEqual(404)

          // Still exactly what its owner published.
          expect((await publicPrice(a.offerId)).amount_minor).toEqual(150000)
          expect(await api.get(`/vendor/flash-deals`, b.headers)).toMatchObject({
            data: { flash_deals: [] },
          })
        })
      })

      describe("refuse, never repair", () => {
        const cases: Array<[string, Record<string, unknown>, RegExp]> = [
          ["dearer than base", { amount_minor: 250000 }, /cheaper/],
          ["equal to base", { amount_minor: 200000 }, /no content/],
          ["zero", { amount_minor: 0 }, /greater than zero/],
          ["negative", { amount_minor: -1000 }, /greater than zero/],
          ["fractional", { amount_minor: 1500.5 }, /whole minor units/],
          [
            "a window in the past",
            { starts_at: hourFromNow(-3), ends_at: hourFromNow(-1) },
            /already closed/,
          ],
          [
            "end before start",
            { starts_at: hourFromNow(3), ends_at: hourFromNow(1) },
            /after starts_at/,
          ],
          ["no end", { ends_at: null }, /ends_at is required/],
          ["a draft list", { status: "draft" }, /published or it does not exist/],
          ["an unpriced currency", { currency_code: "jpy" }, /no base price in jpy/],
          [
            "a buyer-scoped rule",
            { rules: { "customer.groups.id": ["cg_one_buyer"] } },
            /never reach a public surface/,
          ],
        ]

        it.each(cases)("refuses %s, and publishes nothing", async (_label, patch, matcher) => {
          const seller = await seedOffer({ label: "REFUSE", amount: 2000 })
          const refused = await api
            .post(
              `/vendor/flash-deals`,
              { ...openDeal(seller.offerId, 150000), ...patch },
              seller.headers
            )
            .catch((e: { response: { status: number; data: { message: string } } }) => e.response)

          expect(refused.status).toEqual(400)
          expect(refused.data.message).toMatch(matcher)

          const price = await publicPrice(seller.offerId)
          expect(price.source).toEqual("BASE")
          expect(price.amount_minor).toEqual(200000)
          expect(await api.get(`/vendor/flash-deals`, seller.headers)).toMatchObject({
            data: { flash_deals: [] },
          })
        })
      })
    })
  },
})
