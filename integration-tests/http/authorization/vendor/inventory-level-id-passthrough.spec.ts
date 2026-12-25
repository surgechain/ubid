/**
 * 🔒 `update[].id` on `POST /vendor/inventory-items/:id/location-levels/batch`
 * must never choose which row is written.
 *
 * The defect: `VendorUpdateInventoryLocationLevelBatch` declares
 * `id: z.string().optional()` and the route spread `...u` through, re-stamping
 * only `inventory_item_id`. Medusa's `updateInventoryLevels_` resolves the
 * level from (inventory_item_id, location_id) and then returns
 * `{ id, ...update }` — the spread puts the CALLER's id last, so it wins. The
 * base service then selects that row by primary key, with no seller scope
 * anywhere in the write, and assigns the caller's item, location and quantity
 * to it. Both route guards pass cleanly in this attack: the path item is the
 * caller's own and every `location_id` is the caller's own. Only the `id` is
 * foreign.
 *
 * It did not corrupt data TODAY only because the partial unique index
 * `IDX_inventory_level_location_id_inventory_item_id` makes the reparent
 * collide on flush — authorization resting on a storage constraint. The route
 * now drops `id` from the mapped update, so the resolved (item, location) pair
 * is the only thing that selects a row.
 *
 * Each denial has a POSITIVE CONTROL: the same call without the foreign `id`,
 * performed by the same seller, must succeed — otherwise these tests would
 * pass just as well if the route were broken for everyone. And the fixture
 * itself is asserted before the attacks, because the attack is only reachable
 * when the caller ALREADY has a level at its own (item, location): the
 * reviewers found a reservation test that proved nothing precisely because
 * that precondition was missing and the module 404'd before the guard
 * mattered.
 *
 * ⚠️ NOT RUN. Written alongside the fix; the supervisor executes it.
 */

import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { MercurModules, SellerStatus } from "@mercurjs/types"

import { createSellerUser } from "../../../helpers/create-seller-user"

jest.setTimeout(120_000)

type Headers = { headers: Record<string, string> }

type SellerFixture = {
  sellerId: string
  headers: Headers
  itemId: string
  locationId: string
  levelId: string
}

type LevelRow = {
  id: string
  inventory_item_id: string
  location_id: string
  stocked_quantity: number
}

medusaIntegrationTestRunner({
  testSuite: ({ getContainer, api }) => {
    describe("vendor inventory level batch — update[].id cannot select a row", () => {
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

      /** Reads the row straight from the module — the authoritative check that
       * nothing was reparented, which the seller-scoped HTTP read cannot give. */
      const levelRow = async (levelId: string): Promise<LevelRow | undefined> => {
        const query = container.resolve(ContainerRegistrationKeys.QUERY)
        const { data } = await query.graph({
          entity: "inventory_level",
          fields: [
            "id",
            "inventory_item_id",
            "location_id",
            "stocked_quantity",
          ],
          filters: { id: levelId },
        })
        return data[0] as LevelRow | undefined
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
          email: `${label.toLowerCase()}-levelid@medusa.js`,
          name: `Level Id Isolation ${label}`,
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

        const fixture: SellerFixture = {
          sellerId,
          headers,
          itemId,
          locationId,
          levelId: "",
        }
        fixture.levelId = (await levelsOf(fixture)).find(
          (l) => l.location_id === locationId
        )!.id

        return fixture
      }

      beforeAll(async () => {
        container = getContainer()
        a = await seedSeller("SellerA")
        b = await seedSeller("SellerB")
      })

      /**
       * The precondition the whole attack depends on: A must already hold a
       * level at its own (item, location), or the inventory module throws
       * NOT_FOUND from `ensureInventoryLevels` before the forwarded id can
       * matter and every test below would 404 for the wrong reason.
       */
      it("fixture control: both sellers hold a stocked level at their own location", async () => {
        const rowA = await levelRow(a.levelId)
        const rowB = await levelRow(b.levelId)

        expect(rowA).toMatchObject({
          inventory_item_id: a.itemId,
          location_id: a.locationId,
          stocked_quantity: 100,
        })
        expect(rowB).toMatchObject({
          inventory_item_id: b.itemId,
          location_id: b.locationId,
          stocked_quantity: 100,
        })
      })

      it("positive control: A updates its own level with no id at all", async () => {
        const res = await api.post(
          `/vendor/inventory-items/${a.itemId}/location-levels/batch`,
          { update: [{ location_id: a.locationId, stocked_quantity: 42 }] },
          a.headers
        )

        expect(res.status).toEqual(200)
        expect(await levelRow(a.levelId)).toMatchObject({
          inventory_item_id: a.itemId,
          location_id: a.locationId,
          stocked_quantity: 42,
        })
      })

      it("🔑 A cannot steer the write onto B's level row with update[].id", async () => {
        const res = await api
          .post(
            `/vendor/inventory-items/${a.itemId}/location-levels/batch`,
            {
              update: [
                {
                  // B's row. A's own item in the path, A's own location in the
                  // body — every guard on this route passes. Only this wins
                  // the row selection, and only before the fix.
                  id: b.levelId,
                  location_id: a.locationId,
                  stocked_quantity: 7,
                },
              ],
            },
            a.headers
          )
          .catch((e) => e.response)

        // The id is dropped, so this is just an ordinary self-update and
        // succeeds. Before the fix the forwarded id reparented B's row onto
        // A's (item, location) and the unique index aborted the flush — a 500,
        // not a 200, and in a schema without that index a silent hijack.
        expect(res.status).toEqual(200)

        // A's own row took the write, and kept its own identity.
        expect(await levelRow(a.levelId)).toMatchObject({
          id: a.levelId,
          inventory_item_id: a.itemId,
          location_id: a.locationId,
          stocked_quantity: 7,
        })

        // B's row is untouched: still B's item, still B's warehouse, still 100.
        expect(await levelRow(b.levelId)).toMatchObject({
          id: b.levelId,
          inventory_item_id: b.itemId,
          location_id: b.locationId,
          stocked_quantity: 100,
        })

        // And B still sees exactly one level, at its own location.
        const bLevels = await levelsOf(b)
        expect(bLevels.map((l) => l.location_id)).toEqual([b.locationId])
        expect(bLevels[0].stocked_quantity).toEqual(100)
      })

      it("🔑 a forwarded id is ignored, not validated — a nonexistent one changes nothing", async () => {
        const res = await api
          .post(
            `/vendor/inventory-items/${a.itemId}/location-levels/batch`,
            {
              update: [
                {
                  id: "ilev_does_not_exist",
                  location_id: a.locationId,
                  stocked_quantity: 13,
                },
              ],
            },
            a.headers
          )
          .catch((e) => e.response)

        // Proves the fix is "strip", not "resolve and compare": the write lands
        // on the row the (item, location) pair names, whatever the caller said.
        expect(res.status).toEqual(200)
        expect(await levelRow(a.levelId)).toMatchObject({
          id: a.levelId,
          inventory_item_id: a.itemId,
          location_id: a.locationId,
          stocked_quantity: 13,
        })
      })

      it("🔑 the root batch route also refuses to take an id from the caller", async () => {
        // `VendorBatchInventoryLocationLevel` carries no `id` and zod strips
        // unknown keys, so this is a regression pin on the sibling route
        // rather than a new guard.
        const res = await api
          .post(
            `/vendor/inventory-items/location-levels/batch`,
            {
              update: [
                {
                  id: b.levelId,
                  inventory_item_id: a.itemId,
                  location_id: a.locationId,
                  stocked_quantity: 21,
                },
              ],
            },
            a.headers
          )
          .catch((e) => e.response)

        expect(res.status).toEqual(200)
        expect(await levelRow(a.levelId)).toMatchObject({
          id: a.levelId,
          inventory_item_id: a.itemId,
          stocked_quantity: 21,
        })
        expect(await levelRow(b.levelId)).toMatchObject({
          id: b.levelId,
          inventory_item_id: b.itemId,
          location_id: b.locationId,
          stocked_quantity: 100,
        })
      })

      it("positive control: B's own level is still writable by B afterwards", async () => {
        const res = await api.post(
          `/vendor/inventory-items/${b.itemId}/location-levels/batch`,
          { update: [{ location_id: b.locationId, stocked_quantity: 55 }] },
          b.headers
        )

        expect(res.status).toEqual(200)
        expect(await levelRow(b.levelId)).toMatchObject({
          id: b.levelId,
          inventory_item_id: b.itemId,
          location_id: b.locationId,
          stocked_quantity: 55,
        })
      })
    })
  },
})
