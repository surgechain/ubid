/**
 * 🔒 Cross-seller denial on the `/vendor/products/:id` child writes, through the
 * REAL routes (F-39 findings #4, #5, #9 and #10).
 *
 * The defect: each handler resolved the caller's seller id and spent it on
 * `created_by` — an authorship stamp, never an ownership check. The variant
 * routes compounded it: `variant_id` was never checked to belong to `:id`
 * either, while the GET in the very same file filters on
 * `{ id: variant_id, product_id: id }`.
 *
 * Every assertion enters through HTTP: a guard proved by calling the validator
 * directly cannot show that the route calls it. Each denial is paired with a
 * POSITIVE CONTROL performing the same operation as the owning seller —
 * without it these tests would also pass if the routes were simply broken for
 * everyone.
 */

import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { MercurModules, ProductChangeActionType } from "@mercurjs/types"

import { createSellerUser } from "../../../helpers/create-seller-user"
import { createVendorProduct } from "../../../helpers/create-product"

jest.setTimeout(120_000)

type Headers = { headers: Record<string, string> }

medusaIntegrationTestRunner({
  testSuite: ({ getContainer, api }) => {
    describe("F-39 · vendor product child writes — seller isolation", () => {
      let container: MedusaContainer
      let ownerHeaders: Headers
      let intruderHeaders: Headers
      let counter = 0

      beforeAll(async () => {
        container = getContainer()
      })

      beforeEach(async () => {
        ownerHeaders = (
          await createSellerUser(container, {
            email: "variant-owner@test.com",
            name: "Variant Owner",
          })
        ).headers
        intruderHeaders = (
          await createSellerUser(container, {
            email: "variant-intruder@test.com",
            name: "Variant Intruder",
          })
        ).headers
      })

      const seedProduct = async (headers: Headers) => {
        const tag = `_${++counter}`
        const product = await createVendorProduct(api, headers, {
          title: `Isolation Product${tag}`,
          variantTitle: "Original",
          sku: `ISO${tag}`,
        })
        return { productId: product.id, variantId: product.variants[0].id }
      }

      const variantOf = async (productId: string, variantId: string) => {
        const query = container.resolve(ContainerRegistrationKeys.QUERY)
        const { data } = await query.graph({
          entity: "variant",
          fields: ["id", "sku", "title"],
          filters: { id: variantId, product_id: productId },
        })
        return data[0] as { id: string; sku: string; title: string } | undefined
      }

      const changeAuthors = async (productId: string) => {
        const query = container.resolve(ContainerRegistrationKeys.QUERY)
        const { data } = await query.graph({
          entity: "product_change",
          fields: ["id", "created_by", "actions.action"],
          filters: { product_id: productId },
        })
        return (data as Array<{ created_by?: string }>).map(
          (change) => change.created_by
        )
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

      describe("POST /vendor/products/:id/variants/:variant_id (finding #5)", () => {
        it("the owning seller can edit their own variant", async () => {
          const { productId, variantId } = await seedProduct(ownerHeaders)

          const res = await api.post(
            `/vendor/products/${productId}/variants/${variantId}`,
            { sku: "OWNER-SKU" },
            ownerHeaders
          )

          expect(res.status).toEqual(202)
          expect((await variantOf(productId, variantId))!.sku).toEqual(
            "OWNER-SKU"
          )
        })

        it("🔑 another seller cannot rewrite the owner's variant", async () => {
          const { productId, variantId } = await seedProduct(ownerHeaders)

          const err = await api
            .post(
              `/vendor/products/${productId}/variants/${variantId}`,
              { sku: "HIJACKED" },
              intruderHeaders
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          // The write must not have landed behind the error message: with the
          // approval queue off, a staged VARIANT_UPDATE applies immediately.
          expect((await variantOf(productId, variantId))!.sku).not.toEqual(
            "HIJACKED"
          )
          expect(await changeAuthors(productId)).not.toContain(
            intruderHeaders.headers["x-seller-id"]
          )
        })

        it("🔑 a variant belonging to a different product is refused", async () => {
          const owner = await seedProduct(ownerHeaders)
          const intruder = await seedProduct(intruderHeaders)

          // The intruder owns the product in the path and the caller identity
          // is sound — only the variant↔product pairing is wrong.
          const err = await api
            .post(
              `/vendor/products/${intruder.productId}/variants/${owner.variantId}`,
              { sku: "PAIRING-BREAK" },
              intruderHeaders
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(
            (await variantOf(owner.productId, owner.variantId))!.sku
          ).not.toEqual("PAIRING-BREAK")
        })
      })

      describe("DELETE /vendor/products/:id/variants/:variant_id (finding #4)", () => {
        it("the owning seller can remove their own variant", async () => {
          const { productId } = await seedProduct(ownerHeaders)
          const added = await api.post(
            `/vendor/products/${productId}/variants`,
            { title: "Disposable" },
            ownerHeaders
          )
          expect(added.status).toEqual(202)

          const listed = await api.get(
            `/vendor/products/${productId}`,
            ownerHeaders
          )
          const disposable = (
            listed.data.product.variants as Array<{ id: string; title: string }>
          ).find((v) => v.title === "Disposable")!

          const res = await api.delete(
            `/vendor/products/${productId}/variants/${disposable.id}`,
            ownerHeaders
          )

          expect(res.status).toEqual(202)
          expect(await variantOf(productId, disposable.id)).toBeUndefined()
        })

        it("🔑 another seller cannot delete the owner's variant", async () => {
          const { productId, variantId } = await seedProduct(ownerHeaders)

          const err = await api
            .delete(
              `/vendor/products/${productId}/variants/${variantId}`,
              intruderHeaders
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(await variantOf(productId, variantId)).toBeDefined()
        })

        it("🔑 a canonical variant id under someone else's product is refused", async () => {
          const owner = await seedProduct(ownerHeaders)
          const intruder = await seedProduct(intruderHeaders)

          const err = await api
            .delete(
              `/vendor/products/${intruder.productId}/variants/${owner.variantId}`,
              intruderHeaders
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(
            await variantOf(owner.productId, owner.variantId)
          ).toBeDefined()
        })
      })

      describe("POST /vendor/products/:id/variants (finding #9)", () => {
        it("the owning seller can add a variant to their own product", async () => {
          const { productId } = await seedProduct(ownerHeaders)

          const res = await api.post(
            `/vendor/products/${productId}/variants`,
            { title: "Owner Added", sku: "OWNER-ADDED" },
            ownerHeaders
          )

          expect(res.status).toEqual(202)
          const actions = res.data.product_change.actions as Array<{
            action: string
          }>
          expect(
            actions.some(
              (a) => a.action === ProductChangeActionType.VARIANT_ADD
            )
          ).toBe(true)
        })

        it("🔑 another seller cannot add a variant to the owner's product", async () => {
          const { productId } = await seedProduct(ownerHeaders)

          const err = await api
            .post(
              `/vendor/products/${productId}/variants`,
              { title: "Injected", sku: "INJECTED" },
              intruderHeaders
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)

          const listed = await api.get(
            `/vendor/products/${productId}`,
            ownerHeaders
          )
          expect(
            (listed.data.product.variants as Array<{ title: string }>).map(
              (v) => v.title
            )
          ).not.toContain("Injected")
        })
      })

      describe("POST /vendor/products/:id/attributes/batch (finding #10)", () => {
        it("the owning seller can set attributes on their own product", async () => {
          const material = await createGlobalAttribute("Material", [
            "Cotton",
            "Wool",
          ])
          const { productId } = await seedProduct(ownerHeaders)

          const res = await api.post(
            `/vendor/products/${productId}/attributes/batch`,
            {
              add: [
                {
                  id: material.id,
                  value_ids: [material.valueIds.get("Cotton")],
                },
              ],
            },
            ownerHeaders
          )

          expect(res.status).toEqual(202)
          const actions = res.data.product_change.actions as Array<{
            action: string
          }>
          expect(
            actions.some(
              (a) => a.action === ProductChangeActionType.ATTRIBUTE_ADD
            )
          ).toBe(true)
        })

        it("🔑 another seller cannot rewrite the owner's attributes", async () => {
          const material = await createGlobalAttribute("Fabric", [
            "Linen",
            "Silk",
          ])
          const { productId } = await seedProduct(ownerHeaders)

          await api.post(
            `/vendor/products/${productId}/attributes/batch`,
            {
              add: [
                { id: material.id, value_ids: [material.valueIds.get("Linen")] },
              ],
            },
            ownerHeaders
          )

          const err = await api
            .post(
              `/vendor/products/${productId}/attributes/batch`,
              { remove: [material.id] },
              intruderHeaders
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)

          const query = container.resolve(ContainerRegistrationKeys.QUERY)
          const { data } = await query.graph({
            entity: "product",
            fields: ["id", "product_attribute_values.attribute.id"],
            filters: { id: productId },
          })
          const held = (
            data[0] as {
              product_attribute_values?: Array<{ attribute?: { id?: string } }>
            }
          ).product_attribute_values
          expect(
            (held ?? []).map((value) => value.attribute?.id)
          ).toContain(material.id)
        })
      })
    })
  },
})
