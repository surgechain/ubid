/**
 * F-32 · Philippine supply as a buyer sees it.
 *
 * ⚠️ NOT EXECUTED. The host this was written on allows unit tests only — the
 * integration runner boots a full Medusa application and the slot was withheld.
 * Treat every assertion below as UNRUN: its pass/fail is unknown. The
 * invariants it states are proven against a real Postgres database in
 * `apps/api/src/scripts/ph-supply/__tests__/ph-supply-db.unit.spec.ts`, which
 * has been run (55/55). This file exists so the same claims can later be made
 * through HTTP rather than through SQL.
 *
 * ⚠️ The measurement and pickup-address assertions read SQL, not an `apps/api`
 * route, for the reason ADR-010 §10.2 already records: this harness boots core
 * with `integration-tests/src` as its source root, so `apps/api` routes —
 * including `POST /vendor/shipping/variants` — are not on its request path.
 * Driving them from here would prove nothing. They are proven in the unit suite.
 *
 * What this file is for: showing that PH fixture supply reaches a buyer in
 * pesos, in a department the European demo catalogue never filled, carrying a
 * marker no production listing could ever carry — and that it sits BESIDE the
 * European demo data rather than on top of it.
 */

import fs from "fs"
import path from "path"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import {
  IRegionModuleService,
  ISalesChannelModuleService,
  MedusaContainer,
} from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { MercurModules, SellerStatus } from "@mercurjs/types"

import { createSellerUser } from "../../helpers/create-seller-user"
import { createVendorProduct, assignProductsToSeller } from "../../helpers/create-product"
import {
  generatePublishableKey,
  generateStoreHeaders,
} from "../../helpers/create-admin-user"

import { buildPlan } from "../../../apps/api/src/scripts/ph-supply/plan"
import { checkPlan } from "../../../apps/api/src/scripts/ph-supply/invariants"
import { PH_FIXTURE_MARKER } from "../../../apps/api/src/scripts/ph-supply/marker"
import {
  writeMeasurements,
  writePickupAddress,
} from "../../../apps/api/src/scripts/ph-supply/sql"

jest.setTimeout(600000)

const MIGRATIONS = path.join(__dirname, "../../../ops/migrations")
const MIGRATION_FILES = [
  "2026-09-04-ubid-shipping.sql",
  "2026-12-25-ubid-variant-shipping-seller-scope.sql",
  "2026-12-25-ubid-ph-fixture-marker.sql",
]

interface SqlRunner {
  raw: (
    sql: string,
    binds?: Record<string, unknown>
  ) => Promise<{ rows: Record<string, unknown>[] }>
}

interface SellerStatusWriter {
  updateSellers: (data: {
    id: string
    status?: string
    currency_code?: string
  }) => Promise<unknown>
}

interface StoreVariant {
  id: string
  sku: string | null
  calculated_price?: { currency_code?: string } | null
}

interface StoreProduct {
  id: string
  handle: string
  title: string
  variants: StoreVariant[]
}

/** How much of the plan this suite exercises. The unit suite covers all of it. */
const SELLERS_UNDER_TEST = 2
const PRODUCTS_UNDER_TEST = 3

medusaIntegrationTestRunner({
  testSuite: ({ getContainer, api }) => {
    describe("F-32 · PH supply beside the EU demo data", () => {
      const plan = buildPlan("2026-12-25")

      let appContainer: MedusaContainer
      let knex: SqlRunner
      let storeHeaders: { headers: Record<string, string> }
      let phRegionId: string
      let salesChannelId: string

      const sellerIdBySlug = new Map<string, string>()
      const variantIdBySku = new Map<string, string>()

      beforeAll(async () => {
        appContainer = getContainer()
        knex = appContainer.resolve(
          ContainerRegistrationKeys.PG_CONNECTION
        ) as SqlRunner
        for (const file of MIGRATION_FILES) {
          await knex.raw(fs.readFileSync(path.join(MIGRATIONS, file), "utf8"))
        }
      })

      beforeEach(async () => {
        sellerIdBySlug.clear()
        variantIdBySku.clear()

        const salesChannelModule =
          appContainer.resolve<ISalesChannelModuleService>(Modules.SALES_CHANNEL)
        const salesChannel = await salesChannelModule.createSalesChannels({
          name: `PH Store ${Date.now()}`,
        })
        salesChannelId = salesChannel.id

        const regionModule = appContainer.resolve<IRegionModuleService>(
          Modules.REGION
        )
        const region = await regionModule.createRegions({
          name: "Philippines",
          currency_code: "php",
          countries: ["ph"],
        })
        phRegionId = region.id

        const apiKey = await generatePublishableKey(appContainer)
        storeHeaders = generateStoreHeaders({ publishableKey: apiKey })

        const link = appContainer.resolve(ContainerRegistrationKeys.LINK)
        await link.create({
          [Modules.API_KEY]: { publishable_key_id: apiKey.id },
          [Modules.SALES_CHANNEL]: { sales_channel_id: salesChannelId },
        })
      })

      const provision = async () => {
        const sellerModule = appContainer.resolve(
          MercurModules.SELLER
        ) as SellerStatusWriter

        const sellers = plan.sellers.slice(0, SELLERS_UNDER_TEST)
        const products = plan.products.slice(0, PRODUCTS_UNDER_TEST)
        const stockLocationBySlug = new Map<string, string>()
        const shippingProfileBySlug = new Map<string, string>()
        const headersBySlug = new Map<string, { headers: Record<string, string> }>()

        for (const seller of sellers) {
          const created = await createSellerUser(appContainer, {
            email: seller.email,
            name: seller.name,
          })
          const sellerId = created.seller.id as string
          sellerIdBySlug.set(seller.slug, sellerId)
          headersBySlug.set(seller.slug, created.headers)

          await sellerModule.updateSellers({
            id: sellerId,
            status: SellerStatus.OPEN,
            currency_code: seller.currency_code,
          })

          const stockLocation = (
            await api.post(
              `/vendor/stock-locations`,
              { name: seller.stock_location.name },
              created.headers
            )
          ).data.stock_location
          stockLocationBySlug.set(seller.slug, stockLocation.id as string)

          await api.post(
            `/vendor/stock-locations/${stockLocation.id}/sales-channels`,
            { add: [salesChannelId] },
            created.headers
          )

          const shippingProfile = (
            await api.post(
              `/vendor/shipping-profiles`,
              { name: `${seller.name} Profile`, type: "default" },
              created.headers
            )
          ).data.shipping_profile
          shippingProfileBySlug.set(seller.slug, shippingProfile.id as string)

          await writePickupAddress(knex, sellerId, seller)
        }

        const ownerSlug = sellers[0].slug
        const ownerHeaders = headersBySlug.get(ownerSlug)!

        for (const product of products) {
          const created = await createVendorProduct(api, ownerHeaders, {
            title: product.title,
            sku: product.variants[0].sku,
          })
          await api.post(
            `/vendor/sales-channels/${salesChannelId}/products`,
            { add: [created.id] },
            ownerHeaders
          )
          await assignProductsToSeller(
            appContainer,
            sellerIdBySlug.get(ownerSlug)!,
            [created.id]
          )
          variantIdBySku.set(
            product.variants[0].sku,
            created.variants[0].id as string
          )
        }

        const offers = plan.offers.filter(
          (offer) =>
            sellerIdBySlug.has(offer.seller_slug) &&
            variantIdBySku.has(offer.variant_sku)
        )

        for (const offer of offers) {
          await api.post(
            `/vendor/offers`,
            {
              sku: offer.sku,
              variant_id: variantIdBySku.get(offer.variant_sku),
              shipping_profile_id: shippingProfileBySlug.get(offer.seller_slug),
              inventory_items: [
                {
                  title: offer.sku,
                  required_quantity: 1,
                  stock_levels: [
                    {
                      location_id: stockLocationBySlug.get(offer.seller_slug),
                      stocked_quantity: 100,
                    },
                  ],
                },
              ],
              prices: offer.prices.map((price) => ({
                amount: price.amount,
                currency_code: price.currency_code,
              })),
            },
            headersBySlug.get(offer.seller_slug)!
          )
        }

        const measurements = plan.measurements.filter(
          (measurement) =>
            sellerIdBySlug.has(measurement.seller_slug) &&
            variantIdBySku.has(measurement.variant_sku)
        )
        await writeMeasurements(knex, measurements, sellerIdBySlug, variantIdBySku)

        return { products, offers, measurements }
      }

      it("refuses to provision a plan that breaks its own invariants", () => {
        expect(checkPlan(plan, [])).toEqual([])
      })

      it("shows a buyer peso prices, and no other currency, on PH fixture products", async () => {
        const { products } = await provision()

        const response = await api.get(
          `/store/products?handle=${products[0].handle}&region_id=${phRegionId}`,
          storeHeaders
        )
        expect(response.status).toBe(200)

        const returned = response.data.products as StoreProduct[]
        expect(returned.length).toBeGreaterThan(0)

        const currencies = new Set(
          returned.flatMap((product) =>
            product.variants.map((variant) => variant.calculated_price?.currency_code)
          )
        )
        expect([...currencies]).toEqual(["php"])
      })

      it("marks every PH fixture listing so it cannot be read as production supply", async () => {
        const { products } = await provision()

        const response = await api.get(
          `/store/products?handle=${products[0].handle}&region_id=${phRegionId}`,
          storeHeaders
        )
        const returned = response.data.products as StoreProduct[]
        for (const product of returned) {
          expect(product.title.startsWith("[PH-FIXTURE]")).toBe(true)
        }

        const { rows } = await knex.raw(
          `SELECT currency_code, name FROM seller WHERE id = ANY(:ids)`,
          { ids: [...sellerIdBySlug.values()] }
        )
        expect(rows.every((row) => row.currency_code === "php")).toBe(true)
        expect(
          rows.every((row) => String(row.name).startsWith("[PH-FIXTURE]"))
        ).toBe(true)
      })

      it("measures every variant it offers, per seller, in integer grams and millimetres", async () => {
        const { measurements } = await provision()

        const { rows } = await knex.raw(
          `SELECT seller_id, variant_id, weight_grams, length_mm, width_mm,
                  height_mm, shippable_state, source_ref
             FROM ubid_variant_shipping
            WHERE seller_id = ANY(:ids)`,
          { ids: [...sellerIdBySlug.values()] }
        )

        expect(rows).toHaveLength(measurements.length)
        for (const row of rows) {
          expect(Number.isInteger(row.weight_grams)).toBe(true)
          expect(Number(row.weight_grams)).toBeGreaterThan(0)
          expect(Number(row.length_mm)).toBeGreaterThan(0)
          expect(Number(row.width_mm)).toBeGreaterThan(0)
          expect(Number(row.height_mm)).toBeGreaterThan(0)
          expect(row.shippable_state).toBe("SHIPPABLE")
          expect(row.source_ref).toBe(PH_FIXTURE_MARKER)
        }
      })

      it("gives every PH seller a four-level Philippine pickup address", async () => {
        await provision()

        const { rows } = await knex.raw(
          `SELECT country_code, region, province, city_municipality, barangay,
                  postal_code, serviceability
             FROM ubid_seller_pickup_address
            WHERE seller_id = ANY(:ids) AND deleted_at IS NULL`,
          { ids: [...sellerIdBySlug.values()] }
        )

        expect(rows).toHaveLength(sellerIdBySlug.size)
        for (const row of rows) {
          expect(row.country_code).toBe("ph")
          expect(String(row.region).trim().length).toBeGreaterThan(0)
          expect(String(row.province).trim().length).toBeGreaterThan(0)
          expect(String(row.city_municipality).trim().length).toBeGreaterThan(0)
          expect(String(row.barangay).trim().length).toBeGreaterThan(0)
          expect(String(row.postal_code)).toMatch(/^\d{4}$/)
          // A carrier has confirmed nothing, so nothing claims SERVICEABLE.
          expect(row.serviceability).toBe("UNKNOWN")
        }
      })
    })
  },
})
