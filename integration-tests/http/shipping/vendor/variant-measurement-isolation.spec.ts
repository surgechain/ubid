/**
 * 🔒 Cross-seller denial on the measurement entry path, through the REAL route.
 *
 * The defect: `POST /vendor/shipping/variants` resolved the caller's seller id
 * and used it only to require the header and stamp `source_ref`, while
 * `ubid_variant_shipping` was keyed on `variant_id` alone. 193 of 250 live
 * variants are offered by 2-5 sellers, so any seller could overwrite any other
 * seller's measurements for a shared variant.
 *
 * These assertions enter through HTTP on purpose. The same lane was already
 * criticised for proving a guard by importing the function it guards — a test
 * that bypasses the route cannot show the route enforces anything.
 */

import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { MercurModules, SellerStatus } from "@mercurjs/types"

import { createSellerUser } from "../../../helpers/create-seller-user"
import { createVendorProduct } from "../../../helpers/create-product"

jest.setTimeout(600000)

/** ⚠️ TEST FIXTURE SELLERS (F-32) — never mistakable for production stores. */
const FIXTURE_PREFIX = "TESTFIXTURE-MEASURE-DO-NOT-USE"

const MEASUREMENT = {
  weight_grams: 900, length_mm: 330, width_mm: 220, height_mm: 130,
}

medusaIntegrationTestRunner({
  testSuite: ({ api, getContainer }) => {
    describe("F-30 · POST /vendor/shipping/variants — seller isolation", () => {
      let appContainer: MedusaContainer
      let knex: any
      let counter = 0

      let a: { sellerId: string; headers: any; variantId: string }
      let b: { sellerId: string; headers: any; variantId: string }

      const seedSeller = async (label: string) => {
        const tag = `_${label}_${++counter}`
        const result = await createSellerUser(appContainer, {
          email: `${label.toLowerCase()}-measure@example.test`,
          name: `${FIXTURE_PREFIX} ${label}`,
        })
        const sellerId = (result.seller as any).id
        const sellerModule: any = appContainer.resolve(MercurModules.SELLER)
        await sellerModule.updateSellers({ id: sellerId, status: SellerStatus.OPEN })

        const product = await createVendorProduct(api, result.headers, {
          title: `MeasureProd${tag}`, sku: `M${tag}`,
        })
        const variantId = product.variants[0].id

        // Ownership is Mercur's `offer` relation, so an offer must exist for
        // the seller to own the variant at all. Errors are NOT swallowed: a
        // seeding failure here would silently make every seller own nothing,
        // and the isolation assertions would pass for the wrong reason.
        const stockLocation = (await api.post(
          `/vendor/stock-locations`, { name: `MeasureWarehouse${tag}` }, result.headers
        )).data.stock_location
        const shippingProfile = (await api.post(
          `/vendor/shipping-profiles`, { name: `MSP${tag}`, type: "default" }, result.headers
        )).data.shipping_profile

        await api.post(
          `/vendor/offers`,
          {
            sku: `OFM${tag}`,
            variant_id: variantId,
            shipping_profile_id: shippingProfile.id,
            inventory_items: [{
              title: `InvM${tag}`, required_quantity: 1,
              stock_levels: [{ location_id: stockLocation.id, stocked_quantity: 10 }],
            }],
            prices: [{ amount: 250000, currency_code: "php" }],
          },
          result.headers
        )

        return { sellerId, headers: result.headers, variantId }
      }

      const rowsFor = async (variantId: string) =>
        (await knex.raw(
          `SELECT seller_id, weight_grams FROM ubid_variant_shipping
            WHERE variant_id = ? ORDER BY seller_id`,
          [variantId]
        )).rows

      beforeAll(async () => {
        appContainer = getContainer()
        knex = appContainer.resolve(ContainerRegistrationKeys.PG_CONNECTION)

        // uBid's SQL migrations are not part of Medusa's migration run, so the
        // scratch database this harness builds does not have them.
        const fs = require("fs")
        const path = require("path")
        const mig = (f: string) =>
          knex.raw(fs.readFileSync(path.join(__dirname, "../../../../ops/migrations", f), "utf8"))
        await mig("2026-09-04-ubid-shipping.sql")
        await mig("2026-12-25-ubid-variant-shipping-seller-scope.sql")

        a = await seedSeller("SellerA")
        b = await seedSeller("SellerB")

        // Positive control for the fixture itself. Without this, every
        // isolation assertion below would also pass if NO seller owned
        // anything — a refusal for the wrong reason reads identically.
        const aOwns = (await knex.raw(
          `SELECT count(*)::int c FROM offer
            WHERE seller_id = ? AND variant_id = ? AND deleted_at IS NULL`,
          [a.sellerId, a.variantId]
        )).rows[0].c
        expect(aOwns).toBe(1)
      })

      beforeEach(async () => {
        await knex.raw(`DELETE FROM ubid_variant_shipping`)
      })

      it("a seller records measurements for a variant they offer", async () => {
        const res = await api.post(
          `/vendor/shipping/variants`,
          { variant_id: a.variantId, ...MEASUREMENT },
          a.headers
        )
        expect(res.status).toBe(200)
        expect(res.data.variants[0].shippable_state).toBe("SHIPPABLE")
        expect(res.data.variants[0].seller_id).toBe(a.sellerId)
      })

      it("🔑 seller B is REFUSED a variant only seller A offers, and writes nothing", async () => {
        const err = await api.post(
          `/vendor/shipping/variants`,
          { variant_id: a.variantId, ...MEASUREMENT },
          b.headers
        ).catch((e) => e.response)

        expect(err.status).toBe(403)
        expect(err.data.refused_variant_ids).toEqual([a.variantId])
        // The load-bearing half: refusing with a 403 while still writing the
        // row would leave the defect intact behind a polite error message.
        expect(await rowsFor(a.variantId)).toEqual([])
      })

      it("🔑 B cannot overwrite a measurement A has already recorded", async () => {
        await api.post(
          `/vendor/shipping/variants`,
          { variant_id: a.variantId, ...MEASUREMENT },
          a.headers
        )
        await api.post(
          `/vendor/shipping/variants`,
          { variant_id: a.variantId, weight_grams: 5000 },
          b.headers
        ).catch((e) => e.response)

        // A's number survives, unchanged and still attributed to A.
        expect(await rowsFor(a.variantId))
          .toEqual([{ seller_id: a.sellerId, weight_grams: 900 }])
      })

      it("a batch mixing owned and unowned variants is refused ENTIRELY", async () => {
        const err = await api.post(
          `/vendor/shipping/variants`,
          {
            variants: [
              { variant_id: b.variantId, ...MEASUREMENT },
              { variant_id: a.variantId, ...MEASUREMENT },
            ],
          },
          b.headers
        ).catch((e) => e.response)

        expect(err.status).toBe(403)
        expect(err.data.refused_variant_ids).toEqual([a.variantId])
        // Not partially applied: B's own variant must not land either, or a
        // probe would quietly succeed for the half it was entitled to.
        expect(await rowsFor(b.variantId)).toEqual([])
      })

      it("the GET summary is scoped to the caller", async () => {
        await api.post(
          `/vendor/shipping/variants`,
          { variant_id: a.variantId, ...MEASUREMENT },
          a.headers
        )
        const seenByA = await api.get(`/vendor/shipping/variants`, a.headers)
        const seenByB = await api.get(`/vendor/shipping/variants`, b.headers)
        expect(seenByA.data.summary.SHIPPABLE).toBe(1)
        // B measured nothing, so B's worklist is empty — the unscoped count
        // leaked how many other sellers had measured a variant.
        expect(seenByB.data.summary.SHIPPABLE).toBe(0)
      })
    })
  },
})
