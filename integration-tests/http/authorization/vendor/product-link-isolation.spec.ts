/**
 * 🔒 Cross-seller denial on the two marketplace-global product link routes,
 * through the REAL routes (F-39 findings #11 and #12).
 *
 * Neither sales channels nor collections have a `*_seller` link — they are
 * marketplace-global, so every seller can reach the storefront channel id and
 * any merchandised collection. The sales-channel route checked `add` and
 * forwarded `remove` raw, which delists another seller from the storefront;
 * the collection route checked neither side.
 *
 * Each denial is paired with a POSITIVE CONTROL doing the same operation as
 * the owning seller, so the suite cannot pass by breaking the route for
 * everyone.
 */

import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

import { createSellerUser } from "../../../helpers/create-seller-user"
import { createVendorProduct } from "../../../helpers/create-product"

jest.setTimeout(120_000)

type Headers = { headers: Record<string, string> }

medusaIntegrationTestRunner({
  testSuite: ({ getContainer, api }) => {
    describe("F-39 · vendor product link writes — seller isolation", () => {
      let container: MedusaContainer
      let counter = 0

      let owner: Headers
      let intruder: Headers

      beforeAll(async () => {
        container = getContainer()
      })

      beforeEach(async () => {
        owner = (
          await createSellerUser(container, {
            email: "link-owner@test.com",
            name: "Link Owner",
          })
        ).headers
        intruder = (
          await createSellerUser(container, {
            email: "link-intruder@test.com",
            name: "Link Intruder",
          })
        ).headers
      })

      const seedProduct = async (headers: Headers) => {
        const tag = `_${++counter}`
        const product = await createVendorProduct(api, headers, {
          title: `Link Product${tag}`,
          sku: `LNK${tag}`,
        })
        return product.id
      }

      const channelIdsOf = async (productId: string) => {
        const query = container.resolve(ContainerRegistrationKeys.QUERY)
        const { data } = await query.graph({
          entity: "product",
          fields: ["id", "sales_channels.id"],
          filters: { id: productId },
        })
        const product = data[0] as {
          sales_channels?: Array<{ id: string }>
        }
        return (product.sales_channels ?? []).map((channel) => channel.id)
      }

      const collectionIdOf = async (productId: string) => {
        const query = container.resolve(ContainerRegistrationKeys.QUERY)
        const { data } = await query.graph({
          entity: "product",
          fields: ["id", "collection_id"],
          filters: { id: productId },
        })
        return (data[0] as { collection_id: string | null }).collection_id
      }

      describe("POST /vendor/sales-channels/:id/products (finding #11)", () => {
        const createChannel = async () => {
          const service = container.resolve(Modules.SALES_CHANNEL) as {
            createSalesChannels: (
              data: Array<{ name: string }>
            ) => Promise<Array<{ id: string }>>
          }
          const [channel] = await service.createSalesChannels([
            { name: `Channel_${++counter}` },
          ])
          return channel.id
        }

        it("the owning seller can add and then remove their own product", async () => {
          const channelId = await createChannel()
          const productId = await seedProduct(owner)

          const added = await api.post(
            `/vendor/sales-channels/${channelId}/products`,
            { add: [productId] },
            owner
          )
          expect(added.status).toEqual(200)
          expect(await channelIdsOf(productId)).toContain(channelId)

          const removed = await api.post(
            `/vendor/sales-channels/${channelId}/products`,
            { remove: [productId] },
            owner
          )
          expect(removed.status).toEqual(200)
          expect(await channelIdsOf(productId)).not.toContain(channelId)
        })

        it("🔑 another seller cannot delist the owner's product from the channel", async () => {
          const channelId = await createChannel()
          const productId = await seedProduct(owner)

          await api.post(
            `/vendor/sales-channels/${channelId}/products`,
            { add: [productId] },
            owner
          )

          const err = await api
            .post(
              `/vendor/sales-channels/${channelId}/products`,
              { remove: [productId] },
              intruder
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          // The storefront listing survives: a 404 that still ran the workflow
          // would leave the delisting intact behind an error message.
          expect(await channelIdsOf(productId)).toContain(channelId)
        })

        it("🔑 a batch mixing the caller's own product with the owner's is refused entirely", async () => {
          const channelId = await createChannel()
          const victimProductId = await seedProduct(owner)
          const ownProductId = await seedProduct(intruder)

          await api.post(
            `/vendor/sales-channels/${channelId}/products`,
            { add: [victimProductId] },
            owner
          )
          await api.post(
            `/vendor/sales-channels/${channelId}/products`,
            { add: [ownProductId] },
            intruder
          )

          const err = await api
            .post(
              `/vendor/sales-channels/${channelId}/products`,
              { remove: [ownProductId, victimProductId] },
              intruder
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(await channelIdsOf(victimProductId)).toContain(channelId)
          // Not partially applied either — the caller's own half must not land.
          expect(await channelIdsOf(ownProductId)).toContain(channelId)
        })
      })

      describe("POST /vendor/collections/:id/products (finding #12)", () => {
        const createCollection = async () => {
          const service = container.resolve(Modules.PRODUCT) as {
            createProductCollections: (
              data: Array<{ title: string; handle: string }>
            ) => Promise<Array<{ id: string }>>
          }
          const tag = `${++counter}`
          const [collection] = await service.createProductCollections([
            { title: `Collection ${tag}`, handle: `collection-${tag}` },
          ])
          return collection.id
        }

        it("the owning seller can add and then remove their own product", async () => {
          const collectionId = await createCollection()
          const productId = await seedProduct(owner)

          const added = await api.post(
            `/vendor/collections/${collectionId}/products`,
            { add: [productId] },
            owner
          )
          expect(added.status).toEqual(200)
          expect(await collectionIdOf(productId)).toEqual(collectionId)

          const removed = await api.post(
            `/vendor/collections/${collectionId}/products`,
            { remove: [productId] },
            owner
          )
          expect(removed.status).toEqual(200)
          expect(await collectionIdOf(productId)).toBeNull()
        })

        it("🔑 another seller cannot clear the owner's product out of a collection", async () => {
          const collectionId = await createCollection()
          const productId = await seedProduct(owner)

          await api.post(
            `/vendor/collections/${collectionId}/products`,
            { add: [productId] },
            owner
          )

          const err = await api
            .post(
              `/vendor/collections/${collectionId}/products`,
              { remove: [productId] },
              intruder
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(await collectionIdOf(productId)).toEqual(collectionId)
        })

        it("🔑 another seller cannot inject the owner's product into a collection", async () => {
          const collectionId = await createCollection()
          const productId = await seedProduct(owner)

          const err = await api
            .post(
              `/vendor/collections/${collectionId}/products`,
              { add: [productId] },
              intruder
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(await collectionIdOf(productId)).toBeNull()
        })
      })
    })
  },
})
