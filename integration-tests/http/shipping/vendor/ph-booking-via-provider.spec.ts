/**
 * F-31 · Booking entered through the REGISTERED provider, not through an import.
 *
 * `ph-fulfillment-lifecycle.spec.ts` proves the lifecycle, but every booking in
 * it calls `bookShipment` directly — so it would have stayed green while the
 * provider's `createFulfillment` returned `{ data, labels: [] }` and booked
 * nothing. That is precisely the defect F-31 records.
 *
 * This file never imports `bookShipment`. It resolves the uBid fulfillment
 * provider that Medusa itself registered from `medusa-config.ts` and calls it
 * the way Medusa calls it, so the assertions below fail if the delegation is
 * removed again.
 *
 * ⚠️ MOCK PROVEN, NOT REAL CARRIER PROVEN. Every carrier interaction is the
 * deterministic mock, and the serviceability verification it records is stamped
 * SIMULATED for that reason.
 *
 * ⚠️ NOT EXECUTED on the host this was written on — the integration runner slot
 * was held by another process, so this suite is unrun. Treat its pass/fail as
 * unknown until it has actually been run.
 *
 * ⚠️ `POST /vendor/shipping/pickup-addresses/:id/verify` is deliberately NOT
 * driven here. ADR-010 §10.2 already records that this harness boots core with
 * `integration-tests/src` as its source root, so `apps/api` routes are not on
 * its request path; driving that route from here would silently prove nothing.
 * The route is proven in the unit suite instead.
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
import { toParcel } from "../../../../apps/api/src/lib/ubid-shipping/shippability"
import { createPickupAddress } from "../../../../apps/api/src/lib/ubid-shipping/repo"
import { verifyPickupAddress } from "../../../../apps/api/src/lib/ubid-shipping/verification"

jest.setTimeout(600000)

const FIXTURE_PREFIX = "TESTFIXTURE-PH-DO-NOT-USE"

const PH_ADDRESS = {
  contact_name: "Fixture Contact",
  contact_phone: "09171234567",
  country_code: "ph",
  region: "NCR",
  province: "Metro Manila",
  city_municipality: "Quezon City",
  barangay: "Barangay Fixture",
  street_address: "1 Fixture St",
  postal_code: "1127",
}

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
    describe("booking through the registered uBid provider (MOCK PROVEN)", () => {
      let appContainer: MedusaContainer
      let storeHeaders: { headers: Record<string, string> }
      let region: { id: string }
      let salesChannel: { id: string }
      let knex: {
        raw: (sql: string, binds?: Record<string, unknown>) => Promise<{ rows: Record<string, unknown>[] }>
      }
      let provider: {
        createFulfillment: (
          data: Record<string, unknown>, items: unknown[], order: unknown,
          fulfillment: Record<string, unknown>
        ) => Promise<{ data: Record<string, unknown>; labels: unknown[] }>
      }
      let counter = 0

      const approve = async (sellerId: string) => {
        const sellerModule = appContainer.resolve(MercurModules.SELLER) as {
          updateSellers: (input: { id: string; status: string }) => Promise<unknown>
        }
        await sellerModule.updateSellers({ id: sellerId, status: SellerStatus.OPEN })
      }

      const seedPhSeller = async (label: string, providerId: string) => {
        const tag = `_${label}_${++counter}`
        const result = await createSellerUser(appContainer, {
          email: `${label.toLowerCase()}-provider-fixture@example.test`,
          name: `${FIXTURE_PREFIX} ${label}`,
        })
        const sellerId = (result.seller as { id: string }).id
        await approve(sellerId)
        const headers = result.headers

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

        const serviceZone = (await api.post(
          `/vendor/fulfillment-sets/${fulfillmentSet.id}/service-zones`,
          { name: `SZ${tag}`, geo_zones: [{ type: "country", country_code: "ph" }] },
          headers
        )).data.fulfillment_set.service_zones.find(
          (z: { name: string }) => z.name === `SZ${tag}`
        )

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
          title: `${FIXTURE_PREFIX} ${label} Product`,
          shipping_profile_id: shippingProfile.id,
          sales_channels: [{ id: salesChannel.id }],
        })

        return { sellerId, headers, stockLocation, shippingOption, product }
      }

      const orderFor = async (sellerId: string) =>
        (await knex.raw(
          `SELECT order_id FROM order_order_seller_seller WHERE seller_id = :s LIMIT 1`,
          { s: sellerId }
        )).rows[0]?.order_id as string | undefined

      const shipmentsFor = async (sellerId: string) =>
        (await knex.raw(
          `SELECT * FROM ubid_shipment WHERE seller_id = :s`, { s: sellerId }
        )).rows

      const bookingData = (sellerId: string, orderId: string) => ({
        ubid_seller_id: sellerId,
        ubid_order_id: orderId,
        ubid_destination: PH_DEST,
        ubid_parcel: PARCEL,
        ubid_quoted_amount_minor: 14500,
        service_code: "STD",
        currency_code: "php",
      })

      beforeAll(async () => {
        appContainer = getContainer()
        knex = appContainer.resolve(ContainerRegistrationKeys.PG_CONNECTION)

        const boot = bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
        expect(boot.registered).toContain("mock_ph")

        const fs = require("fs")
        const path = require("path")
        await knex.raw(
          fs.readFileSync(
            path.join(__dirname, "../../../../ops/migrations/2026-09-04-ubid-shipping.sql"),
            "utf8"
          )
        )

        // 🔑 The provider instance Medusa built from medusa-config.ts, not one
        // constructed here. If the registration stops producing a uBid
        // provider, this resolve fails and the suite stops.
        const fulfillmentModule = appContainer.resolve(Modules.FULFILLMENT) as {
          retrieveFulfillmentProvider?: (id: string) => Promise<unknown>
        }
        expect(fulfillmentModule).toBeTruthy()
        provider = appContainer.resolve("fp_mock-ph_mock-ph")
        expect(typeof provider.createFulfillment).toBe("function")
      })

      beforeEach(async () => {
        const customerResult = await createCustomerUser(appContainer, {
          email: "ph-provider-buyer@example.test", first_name: "Fixture", last_name: "Buyer",
        })
        const apiKey = await generatePublishableKey(appContainer)
        const base = generateStoreHeaders({ publishableKey: apiKey })
        storeHeaders = { headers: { ...base.headers, ...customerResult.headers.headers } }

        const regionModule: IRegionModuleService = appContainer.resolve(Modules.REGION)
        region = (await regionModule.listRegions({ currency_code: "php" }))[0]
          ?? (await regionModule.createRegions([
            { name: "Philippines", currency_code: "php", countries: ["ph"] },
          ]))[0]

        const channelModule: ISalesChannelModuleService = appContainer.resolve(Modules.SALES_CHANNEL)
        salesChannel = (await channelModule.listSalesChannels({}))[0]
      })

      it("⛔ an UNVERIFIED origin refuses at the provider, and writes no shipment row", async () => {
        const providerId = (await knex.raw(
          `SELECT id FROM fulfillment_provider WHERE id LIKE '%mock-ph%' LIMIT 1`
        )).rows[0].id as string
        const s = await seedPhSeller("UNVERIFIED", providerId)
        const orderId = (await orderFor(s.sellerId)) ?? `order_unverified_${s.sellerId}`

        // The address exists and is well formed. It has simply never been
        // confirmed by a carrier, which is not the same thing as being fine.
        const addr = await createPickupAddress(knex, s.sellerId, PH_ADDRESS)
        expect(addr.serviceability).toBe("UNKNOWN")

        await expect(
          provider.createFulfillment(bookingData(s.sellerId, orderId), [], { id: orderId }, {})
        ).rejects.toThrow(/is UNKNOWN|not usable/)

        expect(await shipmentsFor(s.sellerId)).toHaveLength(0)
      })

      it("a verified origin books through the provider, and a retry returns the SAME waybill", async () => {
        const providerId = (await knex.raw(
          `SELECT id FROM fulfillment_provider WHERE id LIKE '%mock-ph%' LIMIT 1`
        )).rows[0].id as string
        const s = await seedPhSeller("VERIFIED", providerId)
        const orderId = (await orderFor(s.sellerId)) ?? `order_verified_${s.sellerId}`

        const addr = await createPickupAddress(knex, s.sellerId, PH_ADDRESS)
        const verification = await verifyPickupAddress(knex, {
          seller_id: s.sellerId, address_id: addr.id, carrier_id: "mock_ph",
          destination: PH_DEST,
          env: { NODE_ENV: "test", UBID_ALLOW_SIMULATED_VERIFICATION: "true" },
        })
        expect(verification?.serviceability).toBe("SERVICEABLE")
        expect(verification?.verified_at).not.toBeNull()
        expect(verification?.serviceability_reason).toContain("SIMULATED")

        const first = await provider.createFulfillment(
          bookingData(s.sellerId, orderId), [], { id: orderId }, {}
        )
        expect(first.data.awb).toMatch(/^MOCKPH/)

        const second = await provider.createFulfillment(
          bookingData(s.sellerId, orderId), [], { id: orderId }, {}
        )
        expect(second.data.awb).toBe(first.data.awb)
        expect(second.data.ubid_shipment_id).toBe(first.data.ubid_shipment_id)

        const rows = await shipmentsFor(s.sellerId)
        expect(rows).toHaveLength(1)
        expect(rows[0].state).toBe("BOOKED")
      })

      it("⛔ the uncredentialed provider instance still refuses everything", async () => {
        // `jt-ph` is registered in medusa-config and has no adapter. Registration
        // is not enablement, and this is where that is observable in the app.
        const jt = appContainer.resolve("fp_jt-ph_jt-ph") as {
          createFulfillment: (
            d: Record<string, unknown>, i: unknown[], o: unknown, f: Record<string, unknown>
          ) => Promise<unknown>
          validateOption: (d: Record<string, unknown>) => Promise<boolean>
        }
        await expect(jt.validateOption({ service_code: "STD" }))
          .rejects.toThrow(/not connected/)
        await expect(jt.createFulfillment({}, [], {}, {}))
          .rejects.toThrow(/not connected/)
      })
    })
  },
})
