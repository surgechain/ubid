/**
 * 🔒 Cross-seller denial on the two batch routes whose child ids bypassed the
 * parent check, through the REAL routes (F-39 findings #6 and #7).
 *
 * The defect in both: the parent in the path WAS validated, and the `create`
 * branch WAS pinned to it — but `update[].id` and `delete[]` carry child ids
 * that are resolved by id alone. A seller created a throwaway parent of their
 * own and then repriced, reparented or deleted another seller's rows through
 * it. The recurring tell is the asymmetry: `create` pinned, `update`/`delete`
 * raw.
 *
 * Each denial is paired with a POSITIVE CONTROL doing the same operation as
 * the owning seller, so the suite cannot pass by breaking the route for
 * everyone.
 */

import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { createSellerUser } from "../../../helpers/create-seller-user"
import { createVendorProduct } from "../../../helpers/create-product"

jest.setTimeout(120_000)

type Headers = { headers: Record<string, string> }

medusaIntegrationTestRunner({
  testSuite: ({ getContainer, api }) => {
    describe("F-39 · vendor batch child writes — seller isolation", () => {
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
            email: "batch-owner@test.com",
            name: "Batch Owner",
          })
        ).headers
        intruder = (
          await createSellerUser(container, {
            email: "batch-intruder@test.com",
            name: "Batch Intruder",
          })
        ).headers
      })

      describe("POST /vendor/price-lists/:id/prices/batch (finding #6)", () => {
        const seedPriceList = async (headers: Headers, amount: number) => {
          const tag = `_${++counter}`
          const product = await createVendorProduct(api, headers, {
            title: `PL Product${tag}`,
            sku: `PLP${tag}`,
          })
          const variantId = product.variants[0].id

          const priceListId = (
            await api.post(
              `/vendor/price-lists`,
              {
                title: `PL${tag}`,
                description: "isolation",
                type: "override",
                status: "active",
                prices: [{ variant_id: variantId, currency_code: "usd", amount }],
              },
              headers
            )
          ).data.price_list.id as string

          const priceId = (
            await api.get(`/vendor/price-lists/${priceListId}/prices`, headers)
          ).data.prices[0].id as string

          return { priceListId, priceId, variantId }
        }

        const priceRow = async (priceId: string) => {
          const query = container.resolve(ContainerRegistrationKeys.QUERY)
          const { data } = await query.graph({
            entity: "price",
            fields: ["id", "amount", "price_list_id"],
            filters: { id: priceId },
          })
          return data[0] as
            | { id: string; amount: number; price_list_id: string }
            | undefined
        }

        it("the owning seller can reprice and delete their own price-list price", async () => {
          const own = await seedPriceList(owner, 1000)

          const updated = await api.post(
            `/vendor/price-lists/${own.priceListId}/prices/batch`,
            {
              update: [
                {
                  id: own.priceId,
                  variant_id: own.variantId,
                  currency_code: "usd",
                  amount: 1500,
                },
              ],
            },
            owner
          )
          expect(updated.status).toEqual(200)
          expect((await priceRow(own.priceId))!.amount).toEqual(1500)

          const deleted = await api.post(
            `/vendor/price-lists/${own.priceListId}/prices/batch`,
            { delete: [own.priceId] },
            owner
          )
          expect(deleted.status).toEqual(200)
          expect(await priceRow(own.priceId)).toBeUndefined()
        })

        it("🔑 another seller cannot reprice or reparent the owner's price", async () => {
          const victim = await seedPriceList(owner, 1000)
          const attacker = await seedPriceList(intruder, 2000)

          const err = await api
            .post(
              `/vendor/price-lists/${attacker.priceListId}/prices/batch`,
              {
                update: [
                  {
                    id: victim.priceId,
                    variant_id: victim.variantId,
                    currency_code: "usd",
                    amount: 1,
                  },
                ],
              },
              intruder
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)

          // `normalizePrices` force-sets `price_list_id` to the caller's list
          // while keeping the supplied row id, so the row must be unmoved as
          // well as unchanged.
          const row = await priceRow(victim.priceId)
          expect(row!.amount).toEqual(1000)
          expect(row!.price_list_id).toEqual(victim.priceListId)
        })

        it("🔑 another seller cannot delete the owner's price", async () => {
          const victim = await seedPriceList(owner, 1000)
          const attacker = await seedPriceList(intruder, 2000)

          const err = await api
            .post(
              `/vendor/price-lists/${attacker.priceListId}/prices/batch`,
              { delete: [victim.priceId] },
              intruder
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(await priceRow(victim.priceId)).toBeDefined()
        })
      })

      describe("POST /vendor/shipping-options/:id/rules/batch (finding #7)", () => {
        const seedShippingOption = async (headers: Headers) => {
          const tag = `_${++counter}`

          const stockLocation = (
            await api.post(
              `/vendor/stock-locations`,
              { name: `Warehouse${tag}` },
              headers
            )
          ).data.stock_location

          await api.post(
            `/vendor/stock-locations/${stockLocation.id}/fulfillment-sets`,
            { name: `Set${tag}`, type: "shipping" },
            headers
          )

          const fulfillmentSet = (
            await api.get(
              `/vendor/stock-locations/${stockLocation.id}?fields=*fulfillment_sets`,
              headers
            )
          ).data.stock_location.fulfillment_sets[0]

          const serviceZone = (
            await api.post(
              `/vendor/fulfillment-sets/${fulfillmentSet.id}/service-zones`,
              {
                name: `Zone${tag}`,
                geo_zones: [{ type: "country", country_code: "us" }],
              },
              headers
            )
          ).data.fulfillment_set.service_zones.find(
            (zone: { name: string }) => zone.name === `Zone${tag}`
          )

          const shippingProfile = (
            await api.post(
              `/vendor/shipping-profiles`,
              { name: `Profile${tag}`, type: "default" },
              headers
            )
          ).data.shipping_profile

          await api.post(
            `/vendor/stock-locations/${stockLocation.id}/fulfillment-providers`,
            { add: ["manual_manual"] },
            headers
          )

          const shippingOption = (
            await api.post(
              `/vendor/shipping-options`,
              {
                name: `Option${tag}`,
                service_zone_id: serviceZone.id,
                shipping_profile_id: shippingProfile.id,
                provider_id: "manual_manual",
                price_type: "flat",
                type: {
                  label: "Standard",
                  description: "Standard shipping",
                  code: `standard${tag}`,
                },
                prices: [{ currency_code: "usd", amount: 1000 }],
              },
              headers
            )
          ).data.shipping_option

          const ruleId = (
            await api.post(
              `/vendor/shipping-options/${shippingOption.id}/rules/batch`,
              {
                create: [
                  {
                    attribute: "enabled_in_store",
                    operator: "eq",
                    value: "true",
                  },
                ],
              },
              headers
            )
          ).data.created[0].id as string

          return { shippingOptionId: shippingOption.id as string, ruleId }
        }

        const ruleRow = async (ruleId: string) => {
          const query = container.resolve(ContainerRegistrationKeys.QUERY)
          const { data } = await query.graph({
            entity: "shipping_option_rule",
            fields: ["id", "value", "shipping_option_id"],
            filters: { id: ruleId },
          })
          return data[0] as
            | { id: string; value: string; shipping_option_id: string }
            | undefined
        }

        it("the owning seller can update and delete their own rule", async () => {
          const own = await seedShippingOption(owner)

          const updated = await api.post(
            `/vendor/shipping-options/${own.shippingOptionId}/rules/batch`,
            {
              update: [
                {
                  id: own.ruleId,
                  attribute: "enabled_in_store",
                  operator: "eq",
                  value: "false",
                },
              ],
            },
            owner
          )
          expect(updated.status).toEqual(200)
          expect((await ruleRow(own.ruleId))!.value).toEqual("false")

          const deleted = await api.post(
            `/vendor/shipping-options/${own.shippingOptionId}/rules/batch`,
            { delete: [own.ruleId] },
            owner
          )
          expect(deleted.status).toEqual(200)
          expect(await ruleRow(own.ruleId)).toBeUndefined()
        })

        it("🔑 another seller cannot rewrite the owner's rule through their own option", async () => {
          const victim = await seedShippingOption(owner)
          const attacker = await seedShippingOption(intruder)

          const err = await api
            .post(
              `/vendor/shipping-options/${attacker.shippingOptionId}/rules/batch`,
              {
                update: [
                  {
                    id: victim.ruleId,
                    attribute: "enabled_in_store",
                    operator: "eq",
                    value: "false",
                  },
                ],
              },
              intruder
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          const row = await ruleRow(victim.ruleId)
          expect(row!.value).toEqual("true")
          expect(row!.shipping_option_id).toEqual(victim.shippingOptionId)
        })

        it("🔑 another seller cannot delete the owner's rule", async () => {
          const victim = await seedShippingOption(owner)
          const attacker = await seedShippingOption(intruder)

          const err = await api
            .post(
              `/vendor/shipping-options/${attacker.shippingOptionId}/rules/batch`,
              { delete: [victim.ruleId] },
              intruder
            )
            .catch((e) => e.response)

          expect(err.status).toEqual(404)
          expect(await ruleRow(victim.ruleId)).toBeDefined()
        })
      })
    })
  },
})
