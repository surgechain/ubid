// Force the product-request approval queue ON for this suite, as
// `product-delete-seller-isolation.spec.ts` and `product-edit-draft-delete.spec.ts`
// do. The shared test env ships `MEDUSA_FF_PRODUCT_REQUEST=false`; `loadEnv`
// (dotenv) does not override an already-set value. The queue is what makes the
// finding severe in the shape the reviewers described: a DELETE aimed at a
// DRAFT master product auto-confirms and hard-deletes it immediately, so the
// operator never sees it, while a DELETE on a non-draft lands a PENDING
// PRODUCT_DELETE in the queue under the wrong seller's name.
process.env.MEDUSA_FF_PRODUCT_REQUEST = "true"

/**
 * 🔒 "May sell" is not "authored".
 *
 * `product_seller` is defined by docs/PRODUCT.md as *an allowlist controlling
 * which sellers may sell which products* over a single shared catalogue —
 * MANY sellers can be allowlisted on one master product. The ownership helper
 * used to pass on any `product_seller` row, so an allowlisted seller inherited
 * destructive authority over the shared record: hard-delete a draft outright,
 * add or remove variants, rewrite attributes, retitle it. Every other
 * allowlisted seller sells against that record.
 *
 * The split this suite pins down:
 *
 *   AUTHORSHIP required  — DELETE /vendor/products/:id
 *                          POST   /vendor/products/:id
 *                          POST   /vendor/products/:id/variants
 *                          POST   /vendor/products/:id/variants/:variant_id
 *                          DELETE /vendor/products/:id/variants/:variant_id
 *                          POST   /vendor/products/:id/attributes/batch
 *   ELIGIBILITY accepted — POST   /vendor/collections/:id/products
 *                          (and the sibling sales-channel / category links)
 *
 * Three sellers take part: the AUTHOR (created the product), the ALLOWLISTED
 * seller (a `product_seller` row, no authorship) and an OUTSIDER (neither).
 *
 * Positive controls, in the sense the reviewers asked for:
 *  - every denial of the allowlisted seller is paired with the AUTHOR doing
 *    the same call successfully, so the suite cannot pass by breaking the
 *    routes for everyone;
 *  - the allowlist link itself is proved live by the collection control — the
 *    allowlisted seller IS accepted there while the OUTSIDER is refused.
 *    Without that pair, every denial below could pass simply because
 *    `assignProductsToSeller` had silently written nothing, which is the
 *    failure mode that makes an authorization test worthless.
 *
 * ⚠️ NOT RUN. Written alongside the fix; the supervisor executes it.
 */

import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import {
  MercurModules,
  ProductChangeActionType,
  ProductStatus,
} from "@mercurjs/types"

import { createSellerUser } from "../../../helpers/create-seller-user"
import { assignProductsToSeller } from "../../../helpers/create-product"

jest.setTimeout(120_000)

type Headers = { headers: Record<string, string> }

medusaIntegrationTestRunner({
  testSuite: ({ getContainer, api }) => {
    describe("vendor product writes — sell allowlist is not authorship", () => {
      let container: MedusaContainer
      let counter = 0

      /** Created the product. */
      let author: Headers
      let authorSellerId: string
      /** Holds a `product_seller` row for the product. Never authored it. */
      let allowlisted: Headers
      let allowlistedSellerId: string
      /** Neither authored nor allowlisted — the baseline intruder. */
      let outsider: Headers

      beforeAll(async () => {
        container = getContainer()
      })

      beforeEach(async () => {
        const authorUser = await createSellerUser(container, {
          email: "master-author@test.com",
          name: "Master Author",
        })
        author = authorUser.headers
        authorSellerId = (authorUser.seller as { id: string }).id

        const allowlistedUser = await createSellerUser(container, {
          email: "master-allowlisted@test.com",
          name: "Master Allowlisted",
        })
        allowlisted = allowlistedUser.headers
        allowlistedSellerId = (allowlistedUser.seller as { id: string }).id

        outsider = (
          await createSellerUser(container, {
            email: "master-outsider@test.com",
            name: "Master Outsider",
          })
        ).headers
      })

      /**
       * Creates a master product authored by `author` and allowlists
       * `allowlisted` against it. Returns the product plus its first variant.
       */
      const seedSharedProduct = async (
        status: (typeof ProductStatus)[keyof typeof ProductStatus] = ProductStatus.PROPOSED
      ) => {
        const tag = `${++counter}`
        const res = await api.post(
          `/vendor/products`,
          {
            title: `Shared Master ${tag}`,
            status,
            variants: [{ title: "Original", sku: `SHARED-${tag}` }],
          },
          author
        )
        expect(res.data.product.status).toEqual(status)

        const productId = res.data.product.id as string
        const variantId = (
          res.data.product.variants as Array<{ id: string }>
        )[0].id

        await assignProductsToSeller(container, allowlistedSellerId, [productId])

        return { productId, variantId }
      }

      const productExists = async (productId: string) => {
        const got = await api
          .get(`/vendor/products/${productId}`, author)
          .catch((e) => e.response)
        return got.status === 200
      }

      const titleOf = async (productId: string) =>
        (await api.get(`/vendor/products/${productId}`, author)).data.product
          .title as string

      const changesFor = async (productId: string) => {
        const query = container.resolve(ContainerRegistrationKeys.QUERY)
        const { data } = await query.graph({
          entity: "product_change",
          fields: ["id", "status", "created_by", "actions.action"],
          filters: { product_id: productId },
        })
        return data as Array<{
          id: string
          status: string
          created_by?: string
          actions: Array<{ action: string }>
        }>
      }

      const hasAction = async (
        productId: string,
        action: ProductChangeActionType
      ) =>
        (await changesFor(productId)).some((change) =>
          change.actions.some((a) => a.action === action)
        )

      const authorsOf = async (productId: string) =>
        (await changesFor(productId)).map((change) => change.created_by)

      const variantIdsOf = async (productId: string) => {
        const query = container.resolve(ContainerRegistrationKeys.QUERY)
        const { data } = await query.graph({
          entity: "variant",
          fields: ["id"],
          filters: { product_id: productId },
        })
        return (data as Array<{ id: string }>).map((v) => v.id)
      }

      const createGlobalAttribute = async (name: string, values: string[]) => {
        const service = container.resolve(MercurModules.PRODUCT_ATTRIBUTE) as {
          createProductAttributes: (
            data: Array<Record<string, unknown>>
          ) => Promise<Array<{ id: string }>>
          createProductAttributeValues: (
            data: Array<Record<string, unknown>>
          ) => Promise<Array<{ id: string; name: string }>>
        }
        const [attribute] = await service.createProductAttributes([
          {
            name,
            handle: `${name.toLowerCase()}-${++counter}`,
            type: "single_select",
            is_variant_axis: false,
          },
        ])
        const created = await service.createProductAttributeValues(
          values.map((value, rank) => ({
            name: value,
            rank,
            attribute_id: attribute.id,
          }))
        )
        return {
          id: attribute.id,
          valueIds: new Map(created.map((v) => [v.name, v.id])),
        }
      }

      const createCollection = async () => {
        const service = container.resolve(Modules.PRODUCT) as {
          createProductCollections: (
            data: Array<{ title: string; handle: string }>
          ) => Promise<Array<{ id: string }>>
        }
        const tag = `${++counter}`
        const [collection] = await service.createProductCollections([
          { title: `Shared Collection ${tag}`, handle: `shared-coll-${tag}` },
        ])
        return collection.id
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

      /**
       * The control that makes every denial below meaningful: it proves the
       * `product_seller` row really exists and really grants something, by
       * exercising the one branch that is SUPPOSED to accept eligibility.
       */
      describe("the allowlist link is live (eligibility control)", () => {
        it("the allowlisted seller may link the product to a collection, the outsider may not", async () => {
          const { productId } = await seedSharedProduct()
          const collectionId = await createCollection()

          // ELIGIBILITY branch: allowlisted, never authored — accepted.
          const added = await api.post(
            `/vendor/collections/${collectionId}/products`,
            { add: [productId] },
            allowlisted
          )
          expect(added.status).toEqual(200)
          expect(await collectionIdOf(productId)).toEqual(collectionId)

          // Same route, same product, a seller with neither authorship nor an
          // allowlist row — refused. So the 200 above came from the link, not
          // from the route waving everyone through.
          const err = await api
            .post(
              `/vendor/collections/${collectionId}/products`,
              { remove: [productId] },
              outsider
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(await collectionIdOf(productId)).toEqual(collectionId)
        })

        it("the author may also link the product to a collection", async () => {
          const { productId } = await seedSharedProduct()
          const collectionId = await createCollection()

          const added = await api.post(
            `/vendor/collections/${collectionId}/products`,
            { add: [productId] },
            author
          )
          expect(added.status).toEqual(200)
          expect(await collectionIdOf(productId)).toEqual(collectionId)
        })
      })

      describe("DELETE /vendor/products/:id requires AUTHORSHIP", () => {
        it("the author can hard-delete their own DRAFT product", async () => {
          const { productId } = await seedSharedProduct(ProductStatus.DRAFT)

          const res = await api.delete(`/vendor/products/${productId}`, author)
          expect(res.status).toEqual(202)
          expect(await productExists(productId)).toBe(false)
        })

        it("🔑 an allowlisted seller cannot hard-delete the DRAFT master product", async () => {
          const { productId } = await seedSharedProduct(ProductStatus.DRAFT)

          const err = await api
            .delete(`/vendor/products/${productId}`, allowlisted)
            .catch((e) => e.response)

          expect(err.status).toEqual(404)

          // On a draft the delete auto-confirms, so a refusal that still ran
          // the workflow would be indistinguishable from the defect behind a
          // polite error message. The product must still be there.
          expect(await productExists(productId)).toBe(true)
          expect(
            await hasAction(productId, ProductChangeActionType.PRODUCT_DELETE)
          ).toBe(false)
          expect(await authorsOf(productId)).not.toContain(allowlistedSellerId)
        })

        it("🔑 an allowlisted seller cannot even queue a delete of a non-draft master product", async () => {
          const { productId } = await seedSharedProduct(ProductStatus.PROPOSED)

          const err = await api
            .delete(`/vendor/products/${productId}`, allowlisted)
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(await productExists(productId)).toBe(true)
          // Nothing reaches the operator queue under the allowlisted seller's
          // name either — a declined request is still a request the operator
          // had to handle.
          expect(
            await hasAction(productId, ProductChangeActionType.PRODUCT_DELETE)
          ).toBe(false)
        })

        it("the author's non-draft delete still queues (authorship, not status, is the gate)", async () => {
          const { productId } = await seedSharedProduct(ProductStatus.PROPOSED)

          const res = await api.delete(`/vendor/products/${productId}`, author)
          expect(res.status).toEqual(202)
          expect(
            await hasAction(productId, ProductChangeActionType.PRODUCT_DELETE)
          ).toBe(true)
          expect(await authorsOf(productId)).toContain(authorSellerId)
        })
      })

      describe("POST /vendor/products/:id requires AUTHORSHIP", () => {
        it("the author can stage an update on the master product", async () => {
          const { productId } = await seedSharedProduct()

          const res = await api.post(
            `/vendor/products/${productId}`,
            { title: "Retitled By Author" },
            author
          )

          expect(res.status).toEqual(202)
          expect(await hasAction(productId, ProductChangeActionType.UPDATE)).toBe(
            true
          )
        })

        it("🔑 an allowlisted seller cannot retitle the shared master product", async () => {
          const { productId } = await seedSharedProduct()
          const before = await titleOf(productId)

          const err = await api
            .post(
              `/vendor/products/${productId}`,
              { title: "Retitled By Allowlisted" },
              allowlisted
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(await titleOf(productId)).toEqual(before)
          expect(await authorsOf(productId)).not.toContain(allowlistedSellerId)
        })
      })

      describe("POST /vendor/products/:id/variants requires AUTHORSHIP", () => {
        it("the author can add a variant to the master product", async () => {
          const { productId } = await seedSharedProduct()

          const res = await api.post(
            `/vendor/products/${productId}/variants`,
            { title: "Author Added", sku: `AUTH-ADD-${++counter}` },
            author
          )

          expect(res.status).toEqual(202)
          expect(
            await hasAction(productId, ProductChangeActionType.VARIANT_ADD)
          ).toBe(true)
        })

        it("🔑 an allowlisted seller cannot add a variant to the shared master product", async () => {
          const { productId } = await seedSharedProduct()

          const err = await api
            .post(
              `/vendor/products/${productId}/variants`,
              { title: "Allowlist Injected", sku: `ALLOW-ADD-${++counter}` },
              allowlisted
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(
            await hasAction(productId, ProductChangeActionType.VARIANT_ADD)
          ).toBe(false)
          expect(await authorsOf(productId)).not.toContain(allowlistedSellerId)
        })
      })

      describe("POST/DELETE /vendor/products/:id/variants/:variant_id require AUTHORSHIP", () => {
        it("the author can stage a variant update", async () => {
          const { productId, variantId } = await seedSharedProduct()

          const res = await api.post(
            `/vendor/products/${productId}/variants/${variantId}`,
            { sku: `AUTHOR-SKU-${++counter}` },
            author
          )

          expect(res.status).toEqual(202)
          expect(
            await hasAction(productId, ProductChangeActionType.VARIANT_UPDATE)
          ).toBe(true)
        })

        it("🔑 an allowlisted seller cannot rewrite a shared variant", async () => {
          const { productId, variantId } = await seedSharedProduct()

          const err = await api
            .post(
              `/vendor/products/${productId}/variants/${variantId}`,
              { sku: "ALLOWLIST-HIJACK" },
              allowlisted
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(
            await hasAction(productId, ProductChangeActionType.VARIANT_UPDATE)
          ).toBe(false)
          expect(await authorsOf(productId)).not.toContain(allowlistedSellerId)
        })

        it("the author can stage a variant removal", async () => {
          const { productId, variantId } = await seedSharedProduct()

          const res = await api.delete(
            `/vendor/products/${productId}/variants/${variantId}`,
            author
          )

          expect(res.status).toEqual(202)
          expect(
            await hasAction(productId, ProductChangeActionType.VARIANT_REMOVE)
          ).toBe(true)
        })

        it("🔑 an allowlisted seller cannot remove a shared variant", async () => {
          const { productId, variantId } = await seedSharedProduct()

          const err = await api
            .delete(
              `/vendor/products/${productId}/variants/${variantId}`,
              allowlisted
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          // The variant is still on the product — with the queue on nothing
          // should have applied, and with it off this is the assertion that
          // catches a refusal that ran the workflow anyway.
          expect(await variantIdsOf(productId)).toContain(variantId)
          expect(
            await hasAction(productId, ProductChangeActionType.VARIANT_REMOVE)
          ).toBe(false)
        })
      })

      describe("POST /vendor/products/:id/attributes/batch requires AUTHORSHIP", () => {
        it("the author can set attributes on the master product", async () => {
          const attribute = await createGlobalAttribute("AuthorMaterial", [
            "Cotton",
            "Wool",
          ])
          const { productId } = await seedSharedProduct()

          const res = await api.post(
            `/vendor/products/${productId}/attributes/batch`,
            {
              add: [
                {
                  id: attribute.id,
                  value_ids: [attribute.valueIds.get("Cotton")],
                },
              ],
            },
            author
          )

          expect(res.status).toEqual(202)
          expect(
            await hasAction(productId, ProductChangeActionType.ATTRIBUTE_ADD)
          ).toBe(true)
        })

        it("🔑 an allowlisted seller cannot rewrite the shared product's attributes", async () => {
          const attribute = await createGlobalAttribute("AllowlistFabric", [
            "Linen",
            "Silk",
          ])
          const { productId } = await seedSharedProduct()

          const err = await api
            .post(
              `/vendor/products/${productId}/attributes/batch`,
              {
                add: [
                  {
                    id: attribute.id,
                    value_ids: [attribute.valueIds.get("Linen")],
                  },
                ],
              },
              allowlisted
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(
            await hasAction(productId, ProductChangeActionType.ATTRIBUTE_ADD)
          ).toBe(false)
          expect(await authorsOf(productId)).not.toContain(allowlistedSellerId)
        })
      })

      describe("the outsider is still refused everywhere (regression baseline)", () => {
        it("🔑 a seller with neither authorship nor an allowlist row is refused on every destructive branch", async () => {
          const { productId, variantId } = await seedSharedProduct()

          // Thunks, not promises: firing all five up front would leave the
          // rejections unhandled until the loop got round to them.
          const calls: Array<() => Promise<unknown>> = [
            () => api.delete(`/vendor/products/${productId}`, outsider),
            () =>
              api.post(`/vendor/products/${productId}`, { title: "X" }, outsider),
            () =>
              api.post(
                `/vendor/products/${productId}/variants`,
                { title: "X" },
                outsider
              ),
            () =>
              api.post(
                `/vendor/products/${productId}/variants/${variantId}`,
                { sku: "X" },
                outsider
              ),
            () =>
              api.delete(
                `/vendor/products/${productId}/variants/${variantId}`,
                outsider
              ),
          ]

          for (const call of calls) {
            const err = await call().catch(
              (e: { response: { status: number } }) => e.response
            )
            expect((err as { status: number }).status).toEqual(404)
          }

          expect(await productExists(productId)).toBe(true)
          expect(await variantIdsOf(productId)).toContain(variantId)
        })
      })
    })
  },
})
