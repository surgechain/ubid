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
 * ──────────────────────────────────────────────────────────────────────────
 * ⚠️ WHAT WAS WRONG WITH THIS FILE, AND WHAT CHANGED
 *
 * It could not start, and it encoded a contract that no longer exists:
 *
 *   1. It resolved `fp_mock-ph_mock-ph`. Medusa composes a provider id from the
 *      SERVICE's `static identifier` and the configured instance id, so the
 *      real registrations are `fp_ubid-carrier_mock-ph` and
 *      `fp_ubid-carrier_jt-ph`. The old ids threw in `beforeAll`, which meant
 *      every assertion below them was unreachable — a suite that proves nothing
 *      while looking like coverage.
 *   2. It passed the seller, the order id, the destination AND the parcel on
 *      `data`. Since `fe522a6e` none of those are read from there: `data` is
 *      the buyer's checkout selection, so the seller and order come from the
 *      ORDER, the destination from the order's shipping address, and the parcel
 *      is rebuilt from the seller's own measurement rows. A fixture that still
 *      supplies them is asserting a contract that was deliberately removed.
 *   3. It never passed a `fulfillment`, whose id now scopes the idempotency key
 *      (one seller's order can become several parcels), and never seeded a
 *      measurement, without which the F-30 gate refuses before a carrier is
 *      reached.
 *   4. It loaded only `2026-09-04-ubid-shipping.sql`, so the seller-scoped
 *      measurement table the booking path reads did not exist.
 *
 * ⚠️ MOCK PROVEN, NOT REAL CARRIER PROVEN. Every carrier interaction is the
 * deterministic mock, and the serviceability verification it records is stamped
 * SIMULATED for that reason.
 *
 * ⛔ NOT EXECUTED. `medusaIntegrationTestRunner` boots the Medusa application,
 * and the build window this was repaired in forbade booting Medusa. The repair
 * is therefore STATIC: the ids, the call signature, the fixtures and the
 * migrations were corrected against the provider source and against the
 * database-backed unit suites that cover the same contract
 * (`apps/api/src/lib/ubid-shipping/__tests__/booking-path-db.unit.spec.ts` and
 * `carrier-parcel-rebuild-db.unit.spec.ts`, both of which DO run and do pass).
 * Treat this suite's pass/fail as UNKNOWN until it has actually been run.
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
import {
  createPickupAddress, upsertVariantShipping,
} from "../../../../apps/api/src/lib/ubid-shipping/repo"
import { verifyPickupAddress } from "../../../../apps/api/src/lib/ubid-shipping/verification"

jest.setTimeout(600000)

const FIXTURE_PREFIX = "TESTFIXTURE-PH-DO-NOT-USE"

/**
 * 🔑 The provider ids Medusa actually composes: `fp_<service identifier>_<instance id>`,
 * where the identifier is `UbidCarrierFulfillmentService.identifier`
 * ("ubid-carrier") and the instance id comes from `medusa-config.ts`.
 */
const MOCK_PROVIDER_ID = "fp_ubid-carrier_mock-ph"
const JT_PROVIDER_ID = "fp_ubid-carrier_jt-ph"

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

/** The destination the serviceability probe asks the carrier about. */
const PH_DEST = {
  country_code: "ph", region: "Region VII", province: "Cebu",
  city_municipality: "Cebu City", barangay: "Barangay Lahug",
  street_address: "9 Salinas Drive", postal_code: "6000",
  contact_name: "Fixture Buyer", contact_phone: "09181234567",
}

/**
 * ⚠️ The SAME destination in Medusa's own address shape — three levels where
 * the PH hierarchy has four. The region and the barangay have nowhere to live
 * in the address table, so they are read from `metadata`, which is where the
 * checkout puts them and the only place they can honestly come from. Shape is
 * checked there; truth is not. A checkout change is still owed.
 */
const PH_ORDER_ADDRESS = {
  first_name: "Fixture", last_name: "Buyer", phone: PH_DEST.contact_phone,
  address_1: PH_DEST.street_address,
  city: PH_DEST.city_municipality,
  province: PH_DEST.province,
  postal_code: PH_DEST.postal_code,
  country_code: "ph",
  metadata: { region: PH_DEST.region, barangay: PH_DEST.barangay },
}

medusaIntegrationTestRunner({
  testSuite: ({ getContainer, api }) => {
    describe("booking through the registered uBid provider (MOCK PROVEN)", () => {
      let appContainer: MedusaContainer
      let salesChannel: { id: string }
      let knex: {
        raw: (sql: string, binds?: Record<string, unknown>) => Promise<{ rows: Record<string, unknown>[] }>
      }
      /**
       * The provider's own signature, as Medusa calls it: the shipping method's
       * `data`, the FULFILLMENT's items, the ORDER, and the fulfillment row
       * Medusa created before calling.
       */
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

        const variantId = (product.variants as { id: string }[])[0].id

        return { sellerId, headers, stockLocation, shippingOption, product, variantId }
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

      /**
       * ⛔ What `data` may carry, and what it may NOT.
       *
       * Absent on purpose: the seller, the order, the destination and the
       * parcel. `data` is the shipping method's data and originates in the
       * BUYER's checkout selection, so a caller able to put a seller here could
       * book on somebody else's verified origin, and a caller able to put a
       * parcel here could understate the weight the carrier bills.
       */
      const bookingData = () => ({
        ubid_quoted_amount_minor: 14500,
        service_code: "STD",
        currency_code: "php",
      })

      /** The order everything authoritative is derived FROM. */
      const orderPayload = (
        sellerId: string, orderId: string, variantId: string,
        address: Record<string, unknown> | null = PH_ORDER_ADDRESS
      ) => ({
        id: orderId,
        seller_id: sellerId,
        currency_code: "php",
        items: [{ id: `li_${orderId}`, variant_id: variantId, quantity: 1 }],
        shipping_address: address,
      })

      /** The fulfillment items Medusa passes: a LINE ITEM, never a variant. */
      const fulfillmentItems = (orderId: string) =>
        [{ line_item_id: `li_${orderId}`, quantity: 1 }]

      /** Record the measurement the parcel is rebuilt from. Seller-scoped. */
      const measure = (sellerId: string, variantId: string) =>
        upsertVariantShipping(knex, {
          seller_id: sellerId, variant_id: variantId,
          weight_grams: 900, length_mm: 330, width_mm: 220, height_mm: 130,
          source: "SELLER", source_ref: sellerId,
        })

      beforeAll(async () => {
        appContainer = getContainer()
        knex = appContainer.resolve(ContainerRegistrationKeys.PG_CONNECTION)

        const boot = bootstrapCarriers({ NODE_ENV: "test", UBID_ENABLE_MOCK_CARRIER: "true" })
        expect(boot.registered).toContain("mock_ph")

        const fs = require("fs")
        const path = require("path")
        const migrations = path.join(__dirname, "../../../../ops/migrations")
        for (const file of [
          "2026-09-04-ubid-shipping.sql",
          // The booking path reads MEASUREMENTS, and they are seller-scoped.
          // Without this the parcel cannot be rebuilt and nothing books.
          "2026-12-25-ubid-variant-shipping-seller-scope.sql",
        ]) {
          await knex.raw(fs.readFileSync(path.join(migrations, file), "utf8"))
        }

        // 🔑 The provider instance Medusa built from medusa-config.ts, not one
        // constructed here. If the registration stops producing a uBid
        // provider, this resolve fails and the suite stops.
        const fulfillmentModule = appContainer.resolve(Modules.FULFILLMENT) as {
          retrieveFulfillmentProvider?: (id: string) => Promise<unknown>
        }
        expect(fulfillmentModule).toBeTruthy()
        provider = appContainer.resolve(MOCK_PROVIDER_ID)
        expect(typeof provider.createFulfillment).toBe("function")
      })

      beforeEach(async () => {
        // The buyer, the publishable key and the PHP region exist for the same
        // reason the seller's whole storefront is seeded below: the point of
        // this suite is the provider Medusa REGISTERED, so the app around it is
        // built the way the app is. Nothing here is read back — the booking is
        // driven through the provider, not through a cart.
        await createCustomerUser(appContainer, {
          email: "ph-provider-buyer@example.test", first_name: "Fixture", last_name: "Buyer",
        })
        generateStoreHeaders({ publishableKey: await generatePublishableKey(appContainer) })

        const regionModule: IRegionModuleService = appContainer.resolve(Modules.REGION)
        if ((await regionModule.listRegions({ currency_code: "php" })).length === 0) {
          await regionModule.createRegions([
            { name: "Philippines", currency_code: "php", countries: ["ph"] },
          ])
        }

        const channelModule: ISalesChannelModuleService = appContainer.resolve(Modules.SALES_CHANNEL)
        salesChannel = (await channelModule.listSalesChannels({}))[0]
      })

      it("🔑 registers the uBid provider under the id Medusa composes from the service identifier", async () => {
        // The defect that made this whole file unreachable: `fp_mock-ph_mock-ph`
        // is not a provider id. The service's `static identifier` is the first
        // segment, so an instance configured as `mock-ph` registers as
        // `fp_ubid-carrier_mock-ph`.
        const { rows } = await knex.raw(
          `SELECT id FROM fulfillment_provider WHERE id LIKE 'fp_ubid-carrier_%' ORDER BY id`
        )
        const ids = rows.map((r) => r.id as string)
        expect(ids).toContain(MOCK_PROVIDER_ID)
        expect(ids).toContain(JT_PROVIDER_ID)
      })

      it("⛔ an UNVERIFIED origin refuses at the provider, and writes no shipment row", async () => {
        const s = await seedPhSeller("UNVERIFIED", MOCK_PROVIDER_ID)
        const orderId = (await orderFor(s.sellerId)) ?? `order_unverified_${s.sellerId}`
        await measure(s.sellerId, s.variantId)

        // The address exists and is well formed. It has simply never been
        // confirmed by a carrier, which is not the same thing as being fine.
        const addr = await createPickupAddress(knex, s.sellerId, PH_ADDRESS)
        expect(addr.serviceability).toBe("UNKNOWN")

        await expect(
          provider.createFulfillment(
            bookingData(),
            fulfillmentItems(orderId),
            orderPayload(s.sellerId, orderId, s.variantId),
            { id: `ful_${orderId}` }
          )
        ).rejects.toThrow(/is UNKNOWN|not usable/)

        expect(await shipmentsFor(s.sellerId)).toHaveLength(0)
      })

      it("a verified origin books through the provider, and a retry returns the SAME waybill", async () => {
        const s = await seedPhSeller("VERIFIED", MOCK_PROVIDER_ID)
        const orderId = (await orderFor(s.sellerId)) ?? `order_verified_${s.sellerId}`
        await measure(s.sellerId, s.variantId)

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
          bookingData(), fulfillmentItems(orderId),
          orderPayload(s.sellerId, orderId, s.variantId), { id: `ful_${orderId}` }
        )
        expect(first.data.awb).toMatch(/^MOCKPH/)
        // The parcel was rebuilt from the seeded measurement, not supplied.
        expect(first.data.ubid_shipment_id).toBeTruthy()

        const second = await provider.createFulfillment(
          bookingData(), fulfillmentItems(orderId),
          orderPayload(s.sellerId, orderId, s.variantId), { id: `ful_${orderId}` }
        )
        expect(second.data.awb).toBe(first.data.awb)
        expect(second.data.ubid_shipment_id).toBe(first.data.ubid_shipment_id)

        const rows = await shipmentsFor(s.sellerId)
        expect(rows).toHaveLength(1)
        expect(rows[0].state).toBe("BOOKED")
        expect(rows[0].declared_weight_grams).toBe(900)
      })

      it("🔑 two fulfilments of ONE order get TWO waybills — Medusa fulfils partially", async () => {
        const s = await seedPhSeller("PARTIAL", MOCK_PROVIDER_ID)
        const orderId = (await orderFor(s.sellerId)) ?? `order_partial_${s.sellerId}`
        await measure(s.sellerId, s.variantId)

        const addr = await createPickupAddress(knex, s.sellerId, PH_ADDRESS)
        await verifyPickupAddress(knex, {
          seller_id: s.sellerId, address_id: addr.id, carrier_id: "mock_ph",
          destination: PH_DEST,
          env: { NODE_ENV: "test", UBID_ALLOW_SIMULATED_VERIFICATION: "true" },
        })

        const a = await provider.createFulfillment(
          bookingData(), fulfillmentItems(orderId),
          orderPayload(s.sellerId, orderId, s.variantId), { id: `ful_${orderId}_a` }
        )
        const b = await provider.createFulfillment(
          bookingData(), fulfillmentItems(orderId),
          orderPayload(s.sellerId, orderId, s.variantId), { id: `ful_${orderId}_b` }
        )
        // Keyed on (order, seller) alone the second box would travel unlabelled
        // under the first box's waybill.
        expect(b.data.awb).not.toBe(a.data.awb)
        expect(await shipmentsFor(s.sellerId)).toHaveLength(2)
      })

      it("⛔ an UNMEASURED variant refuses before a waybill is bought, and writes no row", async () => {
        // F-30 at the provider: no measurement row for this seller's variant,
        // and nothing falls back to `product` or `product_variant`.
        const s = await seedPhSeller("UNMEASURED", MOCK_PROVIDER_ID)
        const orderId = (await orderFor(s.sellerId)) ?? `order_unmeasured_${s.sellerId}`

        const addr = await createPickupAddress(knex, s.sellerId, PH_ADDRESS)
        await verifyPickupAddress(knex, {
          seller_id: s.sellerId, address_id: addr.id, carrier_id: "mock_ph",
          destination: PH_DEST,
          env: { NODE_ENV: "test", UBID_ALLOW_SIMULATED_VERIFICATION: "true" },
        })

        await expect(
          provider.createFulfillment(
            bookingData(), fulfillmentItems(orderId),
            orderPayload(s.sellerId, orderId, s.variantId), { id: `ful_${orderId}` }
          )
        ).rejects.toThrow(/carrier-rated shipping option|not been measured|measurement/i)

        expect(await shipmentsFor(s.sellerId)).toHaveLength(0)
      })

      it("⛔ an order address with no barangay refuses and NAMES it — three levels against four", async () => {
        // Complete by Medusa's rules, unroutable by a PH courier's. `address_2`
        // is not quietly promoted, and the region/barangay metadata is the only
        // place either level can come from today.
        const s = await seedPhSeller("HALFADDRESS", MOCK_PROVIDER_ID)
        const orderId = (await orderFor(s.sellerId)) ?? `order_halfaddr_${s.sellerId}`
        await measure(s.sellerId, s.variantId)

        const addr = await createPickupAddress(knex, s.sellerId, PH_ADDRESS)
        await verifyPickupAddress(knex, {
          seller_id: s.sellerId, address_id: addr.id, carrier_id: "mock_ph",
          destination: PH_DEST,
          env: { NODE_ENV: "test", UBID_ALLOW_SIMULATED_VERIFICATION: "true" },
        })

        await expect(
          provider.createFulfillment(
            bookingData(), fulfillmentItems(orderId),
            orderPayload(s.sellerId, orderId, s.variantId, {
              ...PH_ORDER_ADDRESS,
              address_2: PH_DEST.barangay,
              metadata: { region: PH_DEST.region },
            }),
            { id: `ful_${orderId}` }
          )
        ).rejects.toThrow(/destination\.barangay/)

        expect(await shipmentsFor(s.sellerId)).toHaveLength(0)
      })

      it("⛔ the uncredentialed provider instance still refuses everything", async () => {
        // `jt-ph` is registered in medusa-config and has no adapter. Registration
        // is not enablement, and this is where that is observable in the app.
        const jt = appContainer.resolve(JT_PROVIDER_ID) as {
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
