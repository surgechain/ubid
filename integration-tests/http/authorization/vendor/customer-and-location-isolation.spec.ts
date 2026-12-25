/**
 * 🔒 Cross-seller denial on the customer-group membership write and the two
 * stock-location writes, through the REAL routes (F-39 findings #13 and #14,
 * plus the `/vendor/reservations` observation in section 4c).
 *
 * The group and the inventory item in the path WERE validated; the
 * caller-supplied ids inside the body were not. Adding another seller's
 * customers to the caller's own group is a write that becomes a PII leak on
 * read-back, and planting stock in another seller's warehouse pollutes their
 * reservations, fulfillment and inventory reporting.
 *
 * Each denial is paired with a POSITIVE CONTROL doing the same operation as
 * the owning seller, so the suite cannot pass by breaking the route for
 * everyone.
 */

import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { MercurModules } from "@mercurjs/types"

import { createSellerUser } from "../../../helpers/create-seller-user"
import { createCustomerUser } from "../../../helpers/create-customer-user"

jest.setTimeout(120_000)

type Headers = { headers: Record<string, string> }

type SellerFixture = { sellerId: string; headers: Headers }

medusaIntegrationTestRunner({
  testSuite: ({ getContainer, api }) => {
    describe("F-39 · vendor customer and location writes — seller isolation", () => {
      let container: MedusaContainer
      let counter = 0

      let owner: SellerFixture
      let intruder: SellerFixture

      const seedSeller = async (label: string): Promise<SellerFixture> => {
        const { seller, headers } = await createSellerUser(container, {
          email: `${label}-isolation@test.com`,
          name: `${label} Isolation`,
        })
        return { sellerId: (seller as { id: string }).id, headers }
      }

      const knowCustomer = async (sellerId: string, customerId: string) => {
        const link = container.resolve(ContainerRegistrationKeys.LINK)
        await link.create({
          [MercurModules.SELLER]: { seller_id: sellerId },
          [Modules.CUSTOMER]: { customer_id: customerId },
        })
      }

      beforeAll(async () => {
        container = getContainer()
      })

      beforeEach(async () => {
        owner = await seedSeller("owner")
        intruder = await seedSeller("intruder")
      })

      describe("POST /vendor/customer-groups/:id/customers (finding #13)", () => {
        const createCustomer = async (sellerId?: string) => {
          const tag = ++counter
          const { customer } = await createCustomerUser(container, {
            email: `group-customer-${tag}@test.com`,
            first_name: "Group",
            last_name: `Customer ${tag}`,
          })
          const customerId = (customer as { id: string }).id
          if (sellerId) {
            await knowCustomer(sellerId, customerId)
          }
          return customerId
        }

        const createGroup = async (headers: Headers) =>
          (
            await api.post(
              `/vendor/customer-groups`,
              { name: `Group_${++counter}` },
              headers
            )
          ).data.customer_group.id as string

        const memberIdsOf = async (groupId: string) => {
          const query = container.resolve(ContainerRegistrationKeys.QUERY)
          const { data } = await query.graph({
            entity: "customer_group",
            fields: ["id", "customers.id"],
            filters: { id: groupId },
          })
          const group = data[0] as { customers?: Array<{ id: string }> }
          return (group.customers ?? []).map((customer) => customer.id)
        }

        it("the owning seller can add and remove their own customer", async () => {
          const groupId = await createGroup(owner.headers)
          const customerId = await createCustomer(owner.sellerId)

          const added = await api.post(
            `/vendor/customer-groups/${groupId}/customers`,
            { add: [customerId] },
            owner.headers
          )
          expect(added.status).toEqual(200)
          expect(await memberIdsOf(groupId)).toContain(customerId)

          const removed = await api.post(
            `/vendor/customer-groups/${groupId}/customers`,
            { remove: [customerId] },
            owner.headers
          )
          expect(removed.status).toEqual(200)
          expect(await memberIdsOf(groupId)).not.toContain(customerId)
        })

        it("🔑 a seller cannot add another seller's customer to their own group", async () => {
          const groupId = await createGroup(intruder.headers)
          const foreignCustomerId = await createCustomer(owner.sellerId)

          const err = await api
            .post(
              `/vendor/customer-groups/${groupId}/customers`,
              { add: [foreignCustomerId] },
              intruder.headers
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(await memberIdsOf(groupId)).not.toContain(foreignCustomerId)

          // The read-back path is what turned this write into a PII leak.
          const readBack = await api.get(
            `/vendor/customer-groups/${groupId}?fields=id,customers.email`,
            intruder.headers
          )
          expect(
            (
              (readBack.data.customer_group.customers ?? []) as Array<{
                id: string
              }>
            ).map((customer) => customer.id)
          ).not.toContain(foreignCustomerId)
        })

        it("🔑 a seller cannot remove another seller's customer from their group", async () => {
          const groupId = await createGroup(owner.headers)
          const customerId = await createCustomer(owner.sellerId)

          await api.post(
            `/vendor/customer-groups/${groupId}/customers`,
            { add: [customerId] },
            owner.headers
          )

          // The intruder does not own the group either, so the parent check
          // answers first — the point is that the membership survives.
          const err = await api
            .post(
              `/vendor/customer-groups/${groupId}/customers`,
              { remove: [customerId] },
              intruder.headers
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(await memberIdsOf(groupId)).toContain(customerId)
        })

        it("🔑 a batch mixing an own customer with a foreign one is refused entirely", async () => {
          const groupId = await createGroup(intruder.headers)
          const ownCustomerId = await createCustomer(intruder.sellerId)
          const foreignCustomerId = await createCustomer(owner.sellerId)

          const err = await api
            .post(
              `/vendor/customer-groups/${groupId}/customers`,
              { add: [ownCustomerId, foreignCustomerId] },
              intruder.headers
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          const members = await memberIdsOf(groupId)
          expect(members).not.toContain(foreignCustomerId)
          expect(members).not.toContain(ownCustomerId)
        })
      })

      describe("stock location ids in the body (finding #14 and section 4c)", () => {
        const seedInventory = async (fixture: SellerFixture) => {
          const tag = `_${++counter}`

          const locationId = (
            await api.post(
              `/vendor/stock-locations`,
              { name: `Warehouse${tag}` },
              fixture.headers
            )
          ).data.stock_location.id as string

          const itemId = (
            await api.post(
              `/vendor/inventory-items`,
              { sku: `SKU${tag}`, title: `Item${tag}` },
              fixture.headers
            )
          ).data.inventory_item.id as string

          return { locationId, itemId }
        }

        const levelsAt = async (locationId: string) => {
          const query = container.resolve(ContainerRegistrationKeys.QUERY)
          const { data } = await query.graph({
            entity: "inventory_level",
            fields: ["id", "inventory_item_id", "location_id"],
            filters: { location_id: locationId },
          })
          return data as Array<{ id: string; inventory_item_id: string }>
        }

        it("the owning seller can stock their own item in their own location", async () => {
          const own = await seedInventory(owner)

          const res = await api.post(
            `/vendor/inventory-items/${own.itemId}/location-levels`,
            { location_id: own.locationId, stocked_quantity: 10 },
            owner.headers
          )

          expect(res.status).toEqual(200)
          expect(
            (await levelsAt(own.locationId)).map((l) => l.inventory_item_id)
          ).toContain(own.itemId)
        })

        it("🔑 a seller cannot plant stock inside another seller's warehouse", async () => {
          const victim = await seedInventory(owner)
          const attacker = await seedInventory(intruder)

          const err = await api
            .post(
              `/vendor/inventory-items/${attacker.itemId}/location-levels`,
              { location_id: victim.locationId, stocked_quantity: 10 },
              intruder.headers
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(
            (await levelsAt(victim.locationId)).map((l) => l.inventory_item_id)
          ).not.toContain(attacker.itemId)
        })

        it("🔑 a reservation cannot be drawn from another seller's warehouse", async () => {
          const victim = await seedInventory(owner)
          const attacker = await seedInventory(intruder)

          await api.post(
            `/vendor/inventory-items/${attacker.itemId}/location-levels`,
            { location_id: attacker.locationId, stocked_quantity: 10 },
            intruder.headers
          )

          // Positive control: the same reservation against the caller's own
          // location is accepted.
          const allowed = await api.post(
            `/vendor/reservations`,
            {
              inventory_item_id: attacker.itemId,
              location_id: attacker.locationId,
              quantity: 1,
            },
            intruder.headers
          )
          expect(allowed.status).toEqual(200)

          const err = await api
            .post(
              `/vendor/reservations`,
              {
                inventory_item_id: attacker.itemId,
                location_id: victim.locationId,
                quantity: 1,
              },
              intruder.headers
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)

          const query = container.resolve(ContainerRegistrationKeys.QUERY)
          const { data } = await query.graph({
            entity: "reservation",
            fields: ["id", "location_id"],
            filters: { location_id: victim.locationId },
          })
          expect(data).toHaveLength(0)
        })
      })
    })
  },
})
