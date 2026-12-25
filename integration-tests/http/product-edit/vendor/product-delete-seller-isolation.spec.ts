// Force the product-request approval queue ON for this suite, as
// `product-edit-draft-delete.spec.ts` does. The shared test env ships
// `MEDUSA_FF_PRODUCT_REQUEST=false`; `loadEnv` (dotenv) does not override an
// already-set value. The queue is what makes finding #3 severe: a DELETE
// aimed at another seller's DRAFT product auto-confirms and hard-deletes it
// immediately, so the operator never sees it.
process.env.MEDUSA_FF_PRODUCT_REQUEST = "true"

/**
 * 🔒 Cross-seller denial on `/vendor/products/:id` writes, through the REAL
 * route (F-39 finding #3, plus the POST branch of the same route).
 *
 * The defect: both handlers resolved the caller's seller id and used it only
 * as `created_by` — an authorship stamp, not an ownership check, exactly the
 * role `source_ref` played in the shipping-variants defect. Each denial below
 * is paired with a POSITIVE CONTROL doing the same operation as the owning
 * seller, so the suite cannot pass by breaking the route for everyone.
 */

import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import {
  ProductChangeActionType,
  ProductChangeStatus,
  ProductStatus,
} from "@mercurjs/types"

import { createSellerUser } from "../../../helpers/create-seller-user"

jest.setTimeout(120_000)

type Headers = { headers: Record<string, string> }

medusaIntegrationTestRunner({
  testSuite: ({ getContainer, api }) => {
    describe("F-39 · /vendor/products/:id — cross-seller write denial", () => {
      let container: MedusaContainer
      let ownerHeaders: Headers
      let intruderHeaders: Headers

      beforeAll(async () => {
        container = getContainer()
      })

      beforeEach(async () => {
        ownerHeaders = (
          await createSellerUser(container, {
            email: "product-owner@test.com",
            name: "Product Owner",
          })
        ).headers
        intruderHeaders = (
          await createSellerUser(container, {
            email: "product-intruder@test.com",
            name: "Product Intruder",
          })
        ).headers
      })

      const createProduct = async (
        title: string,
        status: (typeof ProductStatus)[keyof typeof ProductStatus],
        headers = ownerHeaders
      ): Promise<string> => {
        const res = await api.post(
          `/vendor/products`,
          { title, status },
          headers
        )
        expect(res.data.product.status).toEqual(status)
        return res.data.product.id as string
      }

      const changesFor = async (productId: string) => {
        const query = container.resolve(ContainerRegistrationKeys.QUERY)
        const { data } = await query.graph({
          entity: "product_change",
          fields: ["id", "status", "created_by", "actions.*"],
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

      describe("DELETE /vendor/products/:id (finding #3)", () => {
        it("the owning seller can delete their own draft product", async () => {
          const productId = await createProduct(
            "Owner Draft Disposable",
            ProductStatus.DRAFT
          )

          const res = await api.delete(
            `/vendor/products/${productId}`,
            ownerHeaders
          )
          expect(res.status).toEqual(202)

          const got = await api
            .get(`/vendor/products/${productId}`, ownerHeaders)
            .catch((e) => e.response)
          expect(got.status).toEqual(404)
        })

        it("🔑 another seller cannot hard-delete the owner's DRAFT product", async () => {
          const productId = await createProduct(
            "Owner Draft Target",
            ProductStatus.DRAFT
          )

          const err = await api
            .delete(`/vendor/products/${productId}`, intruderHeaders)
            .catch((e) => e.response)

          expect(err.status).toEqual(404)

          // The product survives. On a draft the delete workflow auto-confirms,
          // so a refusal that still ran the workflow would be indistinguishable
          // from the defect behind a polite error message.
          const got = await api.get(
            `/vendor/products/${productId}`,
            ownerHeaders
          )
          expect(got.status).toEqual(200)

          // And nothing was staged in the owner's audit trail either.
          expect(
            await hasAction(productId, ProductChangeActionType.PRODUCT_DELETE)
          ).toBe(false)
        })

        it("🔑 another seller cannot queue a delete of the owner's non-draft product", async () => {
          const productId = await createProduct(
            "Owner Proposed Target",
            ProductStatus.PROPOSED
          )

          const err = await api
            .delete(`/vendor/products/${productId}`, intruderHeaders)
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(
            await hasAction(productId, ProductChangeActionType.PRODUCT_DELETE)
          ).toBe(false)
        })

        it("the owning seller's non-draft delete still queues for approval", async () => {
          const productId = await createProduct(
            "Owner Proposed Keepme",
            ProductStatus.PROPOSED
          )

          const res = await api.delete(
            `/vendor/products/${productId}`,
            ownerHeaders
          )
          expect(res.status).toEqual(202)

          const change = (await changesFor(productId)).find((c) =>
            c.actions.some(
              (a) => a.action === ProductChangeActionType.PRODUCT_DELETE
            )
          )
          expect(change).toBeDefined()
          expect(change!.status).toEqual(ProductChangeStatus.PENDING)
        })
      })

      describe("POST /vendor/products/:id — the sibling branch", () => {
        it("the owning seller can stage an update on their own product", async () => {
          const productId = await createProduct(
            "Owner Editable",
            ProductStatus.PROPOSED
          )

          const res = await api.post(
            `/vendor/products/${productId}`,
            { title: "Owner Edited" },
            ownerHeaders
          )

          expect(res.status).toEqual(202)
          expect(
            await hasAction(productId, ProductChangeActionType.UPDATE)
          ).toBe(true)
        })

        it("🔑 another seller cannot stage a change against the owner's product", async () => {
          const productId = await createProduct(
            "Owner Edit Target",
            ProductStatus.PROPOSED
          )

          const err = await api
            .post(
              `/vendor/products/${productId}`,
              { title: "Hijacked Title" },
              intruderHeaders
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(await changesFor(productId)).toEqual(
            expect.not.arrayContaining([
              expect.objectContaining({
                created_by: intruderHeaders.headers["x-seller-id"],
              }),
            ])
          )

          const got = await api.get(
            `/vendor/products/${productId}`,
            ownerHeaders
          )
          expect(got.data.product.title).toEqual("Owner Edit Target")
        })
      })
    })
  },
})
