/**
 * 🔒 Cross-seller denial on the inventory location-level batch routes, through
 * the REAL routes (F-39 findings #1 and #2).
 *
 * The defect: `POST /vendor/inventory-items/location-levels/batch` never
 * referenced `seller_context` at all, so a seller could zero out, inflate or
 * delete any competitor's stock levels — many sellers in one request. Its
 * `:id`-scoped sibling validated the parent item and re-stamped
 * `inventory_item_id` on `create`/`update`, but forwarded `delete` as raw
 * `inventory_level` ids that are deleted by id with no item scoping.
 *
 * Every assertion enters through HTTP: a guard proved by calling the validator
 * directly cannot show that the route calls it. Each denial is paired with a
 * POSITIVE CONTROL performing the same operation as the owning seller —
 * without it these tests would also pass if the routes were simply broken for
 * everyone.
 */

import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { MedusaContainer } from "@medusajs/framework/types"
import { MercurModules, SellerStatus } from "@mercurjs/types"

import { createSellerUser } from "../../../helpers/create-seller-user"

jest.setTimeout(120_000)

type Headers = { headers: Record<string, string> }

type SellerFixture = {
  sellerId: string
  headers: Headers
  itemId: string
  locationId: string
  /** A second, empty location used by the delete positive control. */
  spareLocationId: string
  levelId: string
  spareLevelId: string
}

medusaIntegrationTestRunner({
  testSuite: ({ getContainer, api }) => {
    describe("F-39 · vendor inventory location-level batches — seller isolation", () => {
      let container: MedusaContainer
      let counter = 0

      let a: SellerFixture
      let b: SellerFixture

      const approveSeller = async (sellerId: string) => {
        const sellerModule = container.resolve(MercurModules.SELLER) as {
          updateSellers: (data: {
            id: string
            status: SellerStatus
          }) => Promise<unknown>
        }
        await sellerModule.updateSellers({
          id: sellerId,
          status: SellerStatus.OPEN,
        })
      }

      const levelsOf = async (seller: SellerFixture) =>
        (
          await api.get(
            `/vendor/inventory-items/${seller.itemId}/location-levels`,
            seller.headers
          )
        ).data.inventory_levels as Array<{
          id: string
          location_id: string
          stocked_quantity: number
        }>

      const seedSeller = async (label: string): Promise<SellerFixture> => {
        const tag = `${label}_${++counter}`
        const { seller, headers } = await createSellerUser(container, {
          email: `${label.toLowerCase()}-levels@medusa.js`,
          name: `Level Isolation ${label}`,
        })
        const sellerId = (seller as { id: string }).id
        await approveSeller(sellerId)

        const locationId = (
          await api.post(
            `/vendor/stock-locations`,
            { name: `WH_${tag}` },
            headers
          )
        ).data.stock_location.id
        const spareLocationId = (
          await api.post(
            `/vendor/stock-locations`,
            { name: `WH_SPARE_${tag}` },
            headers
          )
        ).data.stock_location.id

        const itemId = (
          await api.post(
            `/vendor/inventory-items`,
            { sku: `SKU_${tag}`, title: `Item ${tag}` },
            headers
          )
        ).data.inventory_item.id

        await api.post(
          `/vendor/inventory-items/${itemId}/location-levels`,
          { location_id: locationId, stocked_quantity: 100 },
          headers
        )
        await api.post(
          `/vendor/inventory-items/${itemId}/location-levels`,
          { location_id: spareLocationId, stocked_quantity: 0 },
          headers
        )

        const fixture: SellerFixture = {
          sellerId,
          headers,
          itemId,
          locationId,
          spareLocationId,
          levelId: "",
          spareLevelId: "",
        }

        const levels = await levelsOf(fixture)
        fixture.levelId = levels.find((l) => l.location_id === locationId)!.id
        fixture.spareLevelId = levels.find(
          (l) => l.location_id === spareLocationId
        )!.id

        return fixture
      }

      const stockedAt = async (seller: SellerFixture, locationId: string) =>
        (await levelsOf(seller)).find((l) => l.location_id === locationId)
          ?.stocked_quantity

      beforeAll(async () => {
        container = getContainer()
        a = await seedSeller("SellerA")
        b = await seedSeller("SellerB")

        // Positive control for the fixture itself: both sellers really do own
        // a stocked level. Without this every denial below would also pass if
        // the seeding silently produced nothing.
        expect(await stockedAt(a, a.locationId)).toEqual(100)
        expect(await stockedAt(b, b.locationId)).toEqual(100)
      })

      describe("POST /vendor/inventory-items/location-levels/batch (finding #1)", () => {
        it("the owning seller can update its own level", async () => {
          const res = await api.post(
            `/vendor/inventory-items/location-levels/batch`,
            {
              update: [
                {
                  inventory_item_id: a.itemId,
                  location_id: a.locationId,
                  stocked_quantity: 42,
                },
              ],
            },
            a.headers
          )

          expect(res.status).toEqual(200)
          expect(await stockedAt(a, a.locationId)).toEqual(42)

          await api.post(
            `/vendor/inventory-items/location-levels/batch`,
            {
              update: [
                {
                  inventory_item_id: a.itemId,
                  location_id: a.locationId,
                  stocked_quantity: 100,
                },
              ],
            },
            a.headers
          )
        })

        it("the owning seller can delete and re-create its own level", async () => {
          const deleted = await api.post(
            `/vendor/inventory-items/location-levels/batch`,
            { delete: [a.spareLevelId], force: true },
            a.headers
          )
          expect(deleted.status).toEqual(200)
          expect((await levelsOf(a)).map((l) => l.id)).not.toContain(
            a.spareLevelId
          )

          const created = await api.post(
            `/vendor/inventory-items/location-levels/batch`,
            {
              create: [
                {
                  inventory_item_id: a.itemId,
                  location_id: a.spareLocationId,
                  stocked_quantity: 0,
                },
              ],
            },
            a.headers
          )
          expect(created.status).toEqual(200)

          a.spareLevelId = (await levelsOf(a)).find(
            (l) => l.location_id === a.spareLocationId
          )!.id
        })

        it("🔑 B cannot zero out A's stock, and A's quantity survives", async () => {
          const err = await api
            .post(
              `/vendor/inventory-items/location-levels/batch`,
              {
                update: [
                  {
                    inventory_item_id: a.itemId,
                    location_id: a.locationId,
                    stocked_quantity: 0,
                  },
                ],
              },
              b.headers
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(await stockedAt(a, a.locationId)).toEqual(100)
        })

        it("🔑 B cannot delete A's level, and the level survives", async () => {
          const err = await api
            .post(
              `/vendor/inventory-items/location-levels/batch`,
              { delete: [a.levelId], force: true },
              b.headers
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect((await levelsOf(a)).map((l) => l.id)).toContain(a.levelId)
        })

        it("🔑 B cannot create a level on A's inventory item", async () => {
          const err = await api
            .post(
              `/vendor/inventory-items/location-levels/batch`,
              {
                create: [
                  {
                    inventory_item_id: a.itemId,
                    location_id: b.locationId,
                    stocked_quantity: 7,
                  },
                ],
              },
              b.headers
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(
            (await levelsOf(a)).map((l) => l.location_id)
          ).not.toContain(b.locationId)
        })

        it("🔑 A cannot plant its own stock inside B's warehouse", async () => {
          const err = await api
            .post(
              `/vendor/inventory-items/location-levels/batch`,
              {
                create: [
                  {
                    inventory_item_id: a.itemId,
                    location_id: b.locationId,
                    stocked_quantity: 7,
                  },
                ],
              },
              a.headers
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(
            (await levelsOf(a)).map((l) => l.location_id)
          ).not.toContain(b.locationId)
        })

        it("🔑 a batch mixing A's own level with B's is refused entirely", async () => {
          const err = await api
            .post(
              `/vendor/inventory-items/location-levels/batch`,
              {
                update: [
                  {
                    inventory_item_id: a.itemId,
                    location_id: a.locationId,
                    stocked_quantity: 1,
                  },
                  {
                    inventory_item_id: b.itemId,
                    location_id: b.locationId,
                    stocked_quantity: 1,
                  },
                ],
              },
              a.headers
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          // Not partially applied: the half A was entitled to must not land
          // either, or a probe would quietly succeed for part of the payload.
          expect(await stockedAt(a, a.locationId)).toEqual(100)
          expect(await stockedAt(b, b.locationId)).toEqual(100)
        })
      })

      describe("POST /vendor/inventory-items/:id/location-levels/batch (finding #2)", () => {
        it("the owning seller can delete a level of its own item", async () => {
          const res = await api.post(
            `/vendor/inventory-items/${b.itemId}/location-levels/batch`,
            { delete: [b.spareLevelId], force: true },
            b.headers
          )

          expect(res.status).toEqual(200)
          expect((await levelsOf(b)).map((l) => l.id)).not.toContain(
            b.spareLevelId
          )

          await api.post(
            `/vendor/inventory-items/${b.itemId}/location-levels`,
            { location_id: b.spareLocationId, stocked_quantity: 0 },
            b.headers
          )
          b.spareLevelId = (await levelsOf(b)).find(
            (l) => l.location_id === b.spareLocationId
          )!.id
        })

        it("🔑 B posts to its OWN item but deletes A's level id — refused", async () => {
          const err = await api
            .post(
              `/vendor/inventory-items/${b.itemId}/location-levels/batch`,
              { delete: [a.levelId], force: true },
              b.headers
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect((await levelsOf(a)).map((l) => l.id)).toContain(a.levelId)
        })

        it("🔑 B cannot post to A's inventory item at all", async () => {
          const err = await api
            .post(
              `/vendor/inventory-items/${a.itemId}/location-levels/batch`,
              {
                update: [{ location_id: a.locationId, stocked_quantity: 0 }],
              },
              b.headers
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(await stockedAt(a, a.locationId)).toEqual(100)
        })

        it("🔑 A cannot create a level for its own item in B's location", async () => {
          const err = await api
            .post(
              `/vendor/inventory-items/${a.itemId}/location-levels/batch`,
              {
                create: [{ location_id: b.locationId, stocked_quantity: 5 }],
              },
              a.headers
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(
            (await levelsOf(a)).map((l) => l.location_id)
          ).not.toContain(b.locationId)
        })

        it("the owning seller can still update a level in its own location", async () => {
          const res = await api.post(
            `/vendor/inventory-items/${a.itemId}/location-levels/batch`,
            {
              update: [{ location_id: a.locationId, stocked_quantity: 55 }],
            },
            a.headers
          )

          expect(res.status).toEqual(200)
          expect(await stockedAt(a, a.locationId)).toEqual(55)
        })
      })
    })
  },
})
