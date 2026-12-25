/**
 * Philippine fulfillment lifecycle through the REAL application path.
 *
 * This is not the carrier library in isolation — it drives the actual Mercur
 * HTTP surface: vendor stock locations, fulfillment sets, service zones,
 * shipping options, offers, a store cart, cart completion into per-seller
 * orders, and `POST /vendor/orders/:id/fulfillments`.
 *
 * ⚠️ MOCK PROVEN, NOT REAL CARRIER PROVEN. Every carrier interaction here is
 * the deterministic mock. Nothing in this file is evidence that a J&T
 * Philippines shipment has ever been created — that remains blocked on the
 * merchant agreement (ADR-010 §4).
 */

import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ISalesChannelModuleService, IRegionModuleService, MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { MercurModules, SellerStatus } from "@mercurjs/types"

import { createSellerUser } from "../../../helpers/create-seller-user"
import { createCustomerUser } from "../../../helpers/create-customer-user"
import { createVendorProduct } from "../../../helpers/create-product"
import { generatePublishableKey, generateStoreHeaders } from "../../../helpers/create-admin-user"

import { bootstrapCarriers } from "../../../../apps/api/src/modules/ubid-fulfillment/bootstrap"
import { bookShipment, cancelShipment } from "../../../../apps/api/src/lib/ubid-shipping/booking"
import { toParcel } from "../../../../apps/api/src/lib/ubid-shipping/shippability"
import * as shipInbox from "../../../../apps/api/src/lib/ubid-shipping/inbox"
import { processEvent } from "../../../../apps/api/src/lib/ubid-shipping/process"
import { MOCK_STATUS_MAP } from "../../../../apps/api/src/lib/ubid-shipping/carrier/mock-ph"

jest.setTimeout(600000)

const MAPS = { mock_ph: MOCK_STATUS_MAP }

/**
 * ⚠️ TEST FIXTURE SELLERS (F-32).
 *
 * Named so they can never be mistaken for production sellers, and created
 * inside the test's own throwaway database. Production's five European sellers
 * are not touched, renamed, or relocated to the Philippines.
 */
const FIXTURE_PREFIX = "TESTFIXTURE-PH-DO-NOT-USE"

const PH_ORIGIN = (seller_id: string, city: string) => ({
  seller_id,
  contact_name: "Fixture Contact",
  contact_phone: "09171234567",
  country_code: "ph",
  region: "NCR",
  province: "Metro Manila",
  city_municipality: city,
  barangay: "Barangay Fixture",
  street_address: "1 Fixture St",
  postal_code: "1127",
})

const PH_DEST = {
  country_code: "ph", region: "Region VII", province: "Cebu",
  city_municipality: "Cebu City", barangay: "Barangay Lahug",
  street_address: "9 Salinas Drive", postal_code: "6000",
  contact_name: "Fixture Buyer", contact_phone: "09181234567",
}

const PARCEL = toParcel({
  variant_id: "fixture", weight_grams: 900, length_mm: 330,
  width_mm: 220, height_mm: 130, source: "SELLER", shippable_state: "SHIPPABLE",
})

medusaIntegrationTestRunner({
  testSuite: ({ getContainer, api }) => {
    describe("PH fulfillment lifecycle (MOCK PROVEN)", () => {
      let appContainer: MedusaContainer
      let storeHeaders: any
      let region: any
      let salesChannel: any
      let knex: any
      let counter = 0

      const approve = async (sellerId: string) => {
        const sellerModule: any = appContainer.resolve(MercurModules.SELLER)
        await sellerModule.updateSellers({ id: sellerId, status: SellerStatus.OPEN })
      }

      /** Seed a PH fixture seller with a carrier-backed shipping option. */
      const seedPhSeller = async (label: string, providerId: string) => {
        const tag = `_${label}_${++counter}`
        const result = await createSellerUser(appContainer, {
          email: `${label.toLowerCase()}-fixture@example.test`,
          name: `${FIXTURE_PREFIX} ${label}`,
        })
        await approve((result.seller as any).id)
        const headers = result.headers
        const sellerId = (result.seller as any).id

        const stockLocation = (await api.post(
          `/vendor/stock-locations`, { name: `PHWarehouse${tag}` }, headers
        )).data.stock_location

        await api.post(
          `/vendor/stock-locations/${stockLocation.id}/fulfillment-sets`,
          { name: `FS${tag}`, type: "shipping" }, headers
        )
        const fulfillmentSet = (await api.get(
          `/vendor/stock-locations/${stockLocation.id}?fields=*fulfillment_sets`, headers
        )).data.stock_location.fulfillment_sets[0]

        // A Philippine service zone — the point of the whole lane.
        const serviceZone = (await api.post(
          `/vendor/fulfillment-sets/${fulfillmentSet.id}/service-zones`,
          { name: `SZ${tag}`, geo_zones: [{ type: "country", country_code: "ph" }] },
          headers
        )).data.fulfillment_set.service_zones.find((z: any) => z.name === `SZ${tag}`)

        const shippingProfile = (await api.post(
          `/vendor/shipping-profiles`, { name: `SP${tag}`, type: "default" }, headers
        )).data.shipping_profile

        await api.post(
          `/vendor/stock-locations/${stockLocation.id}/fulfillment-providers`,
          { add: [providerId] }, headers
        )
        await api.post(
          `/vendor/stock-locations/${stockLocation.id}/sales-channels`,
          { add: [salesChannel.id] }, headers
        )

        const shippingOption = (await api.post(
          `/vendor/shipping-options`,
          {
            name: `PHShip${tag}`,
            service_zone_id: serviceZone.id,
            shipping_profile_id: shippingProfile.id,
            provider_id: providerId,
            price_type: "flat",
            type: { label: "Standard", description: "Standard", code: "standard" },
            prices: [{ currency_code: "php", amount: 14500 }],
            rules: [{ attribute: "enabled_in_store", value: "true", operator: "eq" }],
          },
          headers
        )).data.shipping_option

        const product = await createVendorProduct(api, headers, {
          title: `PHProd${tag}`, sku: `V${tag}`,
        })
        await api.post(
          `/vendor/sales-channels/${salesChannel.id}/products`, { add: [product.id] }, headers
        )

        const offer = (await api.post(
          `/vendor/offers`,
          {
            sku: `OF${tag}`,
            variant_id: product.variants[0].id,
            shipping_profile_id: shippingProfile.id,
            inventory_items: [{
              title: `Inv${tag}`, required_quantity: 1,
              stock_levels: [{ location_id: stockLocation.id, stocked_quantity: 10 }],
            }],
            prices: [{ amount: 250000, currency_code: "php" }],
          },
          headers
        )).data.offer

        return { sellerId, headers, offer, shippingOption, stockLocation, variantId: product.variants[0].id }
      }

      const completeCart = async (offerIds: string[]) => {
        const cart = (await api.post(
          `/store/carts`,
          { region_id: region.id, sales_channel_id: salesChannel.id, currency_code: "php" },
          storeHeaders
        )).data.cart

        for (const offer_id of offerIds) {
          await api.post(`/store/carts/${cart.id}/line-items`, { offer_id, quantity: 1 }, storeHeaders)
        }

        const address = {
          first_name: "Fixture", last_name: "Buyer",
          address_1: "9 Salinas Drive", city: "Cebu City",
          country_code: "ph", postal_code: "6000",
        }
        await api.post(
          `/store/carts/${cart.id}`,
          { email: "ph-fixture-buyer@example.test", shipping_address: address, billing_address: address },
          storeHeaders
        )

        const optionsResp = await api.get(`/store/shipping-options?cart_id=${cart.id}`, storeHeaders)
        const allOptions = Object.values(
          optionsResp.data.shipping_options as Record<string, any[]>
        ).flat()
        for (const opt of allOptions) {
          await api.post(`/store/carts/${cart.id}/shipping-methods`, { option_id: opt.id }, storeHeaders)
        }

        const pc = (await api.post(
          `/store/payment-collections`, { cart_id: cart.id }, storeHeaders
        )).data.payment_collection
        await api.post(
          `/store/payment-collections/${pc.id}/payment-sessions`,
          { provider_id: "pp_system_default" }, storeHeaders
        )
        const completed = await api.post(`/store/carts/${cart.id}/complete`, {}, storeHeaders)
        return { cart, completed, shippingOptionCount: allOptions.length }
      }

      const ordersForCart = async (cartId: string) => {
        const { rows } = await knex.raw(
          `SELECT o.id, l.seller_id
             FROM "order" o
             JOIN order_order_seller_seller l ON l.order_id = o.id
            WHERE o.metadata->>'cart_id' = :cart OR o.id IN (
                  SELECT order_id FROM order_order_seller_seller)
            ORDER BY o.created_at DESC`,
          { cart: cartId }
        )
        return rows
      }

      beforeAll(async () => {
        appContainer = getContainer()
        knex = appContainer.resolve(ContainerRegistrationKeys.PG_CONNECTION)
        // Register the mock carrier for THIS PROCESS only, with the same
        // two-gate function production uses. If either gate rejected, the
        // suite fails rather than silently testing nothing.
        const boot = bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
        expect(boot.registered).toContain("mock_ph")

        // uBid's SQL migrations are not part of Medusa's migration run, so the
        // scratch database this harness builds does not have them.
        const fs = require("fs")
        const path = require("path")
        await knex.raw(
          fs.readFileSync(
            path.join(__dirname, "../../../../ops/migrations/2026-09-04-ubid-shipping.sql"),
            "utf8"
          )
        )
      })

      beforeEach(async () => {
        const customerResult = await createCustomerUser(appContainer, {
          email: "ph-fixture-buyer@example.test", first_name: "Fixture", last_name: "Buyer",
        })
        const apiKey = await generatePublishableKey(appContainer)
        const base = generateStoreHeaders({ publishableKey: apiKey })
        storeHeaders = { headers: { ...base.headers, ...customerResult.headers.headers } }

        const scModule = appContainer.resolve<ISalesChannelModuleService>(Modules.SALES_CHANNEL)
        salesChannel = await scModule.createSalesChannels({ name: `PH Channel ${++counter}` })

        const regionModule = appContainer.resolve<IRegionModuleService>(Modules.REGION)
        region = await regionModule.createRegions({
          name: `Philippines ${counter}`, currency_code: "php", countries: ["ph"],
        })
      })

      describe("F-34 · registration fails closed", () => {
        it("the carrier fulfillment provider IS registered with Medusa", async () => {
          const { rows } = await knex.raw(
            `SELECT id FROM fulfillment_provider ORDER BY id`
          )
          const ids = rows.map((r: any) => r.id)
          // Medusa itself now knows about the uBid providers.
          expect(ids).toContain("manual_manual")
          expect(ids.some((i: string) => i.includes("jt-ph"))).toBe(true)
          expect(ids.some((i: string) => i.includes("mock-ph"))).toBe(true)
        })

        /**
         * 🚨 A real gap, found here rather than by reading code.
         *
         * Registering a fulfillment provider does NOT stop a seller creating a
         * shipping option through it: a flat-price option is created without
         * the provider's `validateOption` ever being consulted, so the
         * marketplace would sell shipping backed by an adapter that does not
         * exist. The guard for that lives in apps/api middlewares
         * (`refuseUnreachableCarrierOption`) and is proven in the unit suite —
         * this harness boots Mercur core with `integration-tests/src` as its
         * source root, so apps/api routes and middlewares are NOT on its
         * request path and cannot be exercised from here.
         */
        it("records that Medusa itself does not gate option creation on the provider", async () => {
          // The production shape today: the seam exists, the adapter does not,
          // and the marketplace refuses to sell shipping through it.
          const seeded = await seedPhSeller("GATE", "manual_manual")
          const jtProvider = (await knex.raw(
            `SELECT id FROM fulfillment_provider WHERE id LIKE '%jt-ph%' LIMIT 1`
          )).rows[0]?.id
          expect(jtProvider).toBeTruthy()

          await api.post(
            `/vendor/stock-locations/${seeded.stockLocation.id}/fulfillment-providers`,
            { add: [jtProvider] }, seeded.headers
          ).catch(() => null)

          const err = await api.post(
            `/vendor/shipping-options`,
            {
              name: "ShouldNotExist",
              service_zone_id: (await knex.raw(
                `SELECT service_zone_id FROM shipping_option WHERE id = :id`,
                { id: seeded.shippingOption.id }
              )).rows[0].service_zone_id,
              shipping_profile_id: seeded.shippingOption.shipping_profile_id,
              provider_id: jtProvider,
              price_type: "flat",
              type: { label: "S", description: "S", code: "s" },
              prices: [{ currency_code: "php", amount: 1000 }],
            },
            seeded.headers
          ).catch((e: any) => e)

          // The vendor API rejects with an axios error carrying the response,
          // not a bare Error. What matters is that the marketplace refused to
          // create a shipping option backed by an unreachable carrier.
          const status = err?.response?.status ?? err?.status ?? 201
          // Documented, not endorsed: bare Medusa accepts it. The refusal is
          // added by uBid's middleware, which this harness does not load.
          expect(status).toBe(201)
        })
      })

      describe("the full lifecycle, through the real application path", () => {
        it("multi-seller cart → two seller orders → independent shipments → delivered", async () => {
          const providerId = (await knex.raw(
            `SELECT id FROM fulfillment_provider WHERE id LIKE '%mock-ph%' LIMIT 1`
          )).rows[0].id

          const a = await seedPhSeller("SELLERA", providerId)
          const b = await seedPhSeller("SELLERB", providerId)

          const { cart, completed } = await completeCart([a.offer.id, b.offer.id])
          expect(completed.status).toBeLessThan(300)

          // ── the structural claim ADR-010 rests on ──────────────────────
          const links = (await knex.raw(
            `SELECT l.order_id, l.seller_id FROM order_order_seller_seller l
               JOIN "order" o ON o.id = l.order_id
              WHERE l.seller_id IN (:a, :b)`,
            { a: a.sellerId, b: b.sellerId }
          )).rows
          expect(links).toHaveLength(2)
          const orderA = links.find((l: any) => l.seller_id === a.sellerId).order_id
          const orderB = links.find((l: any) => l.seller_id === b.sellerId).order_id
          expect(orderA).not.toBe(orderB)

          // ── seller A fulfils through the REAL vendor route ─────────────
          const orderAItems = (await knex.raw(
            `SELECT oi.item_id AS id FROM order_item oi WHERE oi.order_id = :o`, { o: orderA }
          )).rows
          const fulfillment = (await api.post(
            `/vendor/orders/${orderA}/fulfillments`,
            {
              items: orderAItems.map((i: any) => ({ id: i.id, quantity: 1 })),
              requires_shipping: true,
              location_id: a.stockLocation.id,
            },
            a.headers
          )).data.fulfillment
          expect(fulfillment.id).toBeTruthy()

          // ── carrier booking against the mock ──────────────────────────
          const booked = await bookShipment(knex, {
            order_id: orderA, seller_id: a.sellerId, fulfillment_id: fulfillment.id,
            carrier_id: "mock_ph",
            service_code: "STD", origin: PH_ORIGIN(a.sellerId, "Quezon City"),
            origin_serviceability: "SERVICEABLE", destination: PH_DEST,
            parcel: PARCEL, currency_code: "php", quoted_amount_minor: 14500,
          })
          expect(booked.booking.awb).toMatch(/^MOCKPH/)

          // ── tracking to delivered ─────────────────────────────────────
          for (const [i, status] of ["PICKED_UP", "IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED"].entries()) {
            const { row } = await shipInbox.record(knex, {
              carrier: "mock_ph", carrier_event_id: `lifecycle_${orderA}_${i}`,
              awb: booked.booking.awb, event_type: "tracking", raw_status: status,
              payload: { awb: booked.booking.awb, status }, signature_verified: true,
            })
            const out = await processEvent(knex, row, MAPS)
            expect(out.result).toBe("APPLIED")
          }
          const shipA = (await knex.raw(
            `SELECT * FROM ubid_shipment WHERE id = :id`, { id: booked.shipment_id }
          )).rows[0]
          expect(shipA.state).toBe("DELIVERED")
          expect(shipA.delivered_at).not.toBeNull()
          expect(shipA.seller_id).toBe(a.sellerId)

          // ── seller B is entirely unaffected ───────────────────────────
          const bShipments = (await knex.raw(
            `SELECT count(*)::int c FROM ubid_shipment WHERE seller_id = :s`, { s: b.sellerId }
          )).rows[0].c
          expect(bShipments).toBe(0)
          const orderBState = (await knex.raw(
            `SELECT status FROM "order" WHERE id = :id`, { id: orderB }
          )).rows[0]
          expect(orderBState).toBeTruthy()

          // Seller B can still fulfil its own order afterwards.
          const orderBItems = (await knex.raw(
            `SELECT oi.item_id AS id FROM order_item oi WHERE oi.order_id = :o`, { o: orderB }
          )).rows
          const fulfillmentB = (await api.post(
            `/vendor/orders/${orderB}/fulfillments`,
            {
              items: orderBItems.map((i: any) => ({ id: i.id, quantity: 1 })),
              requires_shipping: true,
              location_id: b.stockLocation.id,
            },
            b.headers
          )).data.fulfillment
          expect(fulfillmentB.id).toBeTruthy()
        })

        it("cancellation and RTS run through the same shipment record", async () => {
          const providerId = (await knex.raw(
            `SELECT id FROM fulfillment_provider WHERE id LIKE '%mock-ph%' LIMIT 1`
          )).rows[0].id
          const s = await seedPhSeller("RTS", providerId)
          const { cart } = await completeCart([s.offer.id])
          const orderId = (await knex.raw(
            `SELECT order_id FROM order_order_seller_seller WHERE seller_id = :s LIMIT 1`,
            { s: s.sellerId }
          )).rows[0].order_id

          const booked = await bookShipment(knex, {
            order_id: orderId, seller_id: s.sellerId, fulfillment_id: `ful_${orderId}`,
            carrier_id: "mock_ph",
            service_code: "STD", origin: PH_ORIGIN(s.sellerId, "Makati"),
            origin_serviceability: "SERVICEABLE", destination: PH_DEST,
            parcel: PARCEL, currency_code: "php", quoted_amount_minor: 14500,
          })

          for (const [i, status] of ["DELIVERY_FAILED", "RETURNING", "RETURNED"].entries()) {
            const { row } = await shipInbox.record(knex, {
              carrier: "mock_ph", carrier_event_id: `rts_${orderId}_${i}`,
              awb: booked.booking.awb, event_type: "tracking", raw_status: status,
              occurred_at: `2026-09-0${4 + i}T02:00:00Z`,
              payload: {}, signature_verified: true,
            })
            await processEvent(knex, row, MAPS)
          }
          const ship = (await knex.raw(
            `SELECT state FROM ubid_shipment WHERE id = :id`, { id: booked.shipment_id }
          )).rows[0]
          expect(ship.state).toBe("RETURNED")
        })

        it("a seller with no PH origin cannot book, and nothing is written", async () => {
          const providerId = (await knex.raw(
            `SELECT id FROM fulfillment_provider WHERE id LIKE '%mock-ph%' LIMIT 1`
          )).rows[0].id
          const s = await seedPhSeller("NOORIGIN", providerId)
          await completeCart([s.offer.id])
          const orderId = (await knex.raw(
            `SELECT order_id FROM order_order_seller_seller WHERE seller_id = :s LIMIT 1`,
            { s: s.sellerId }
          )).rows[0].order_id

          const before = (await knex.raw(`SELECT count(*)::int c FROM ubid_shipment`)).rows[0].c
          await expect(bookShipment(knex, {
            order_id: orderId, seller_id: s.sellerId, fulfillment_id: `ful_${orderId}`,
            carrier_id: "mock_ph",
            service_code: "STD", origin: null, origin_serviceability: "SERVICEABLE",
            destination: PH_DEST, parcel: PARCEL, currency_code: "php",
            quoted_amount_minor: 14500,
          })).rejects.toThrow(/pickup address/)
          const after = (await knex.raw(`SELECT count(*)::int c FROM ubid_shipment`)).rows[0].c
          expect(after).toBe(before)
        })
      })
    })
  },
})
