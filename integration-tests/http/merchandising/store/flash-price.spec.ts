/**
 * C-14's read layer, reached through the real HTTP surface.
 *
 * ADR-013 D-1: `effectivePriceFor`, `displayPriceFor`, `expiredButActiveLists`
 * and `sweepExpiredPriceLists` were built, proven and called by nothing. This
 * spec drives the store route and the scheduled job that now call them, and
 * asserts the refusals that are the whole point of the module:
 *
 *   an expired deal prices nothing · a draft list prices nothing · a
 *   buyer-scoped (rule-carrying) list is never public · a dearer "deal" never
 *   wins · no strikethrough without recorded history · percentages round down.
 */

import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import type {
  IRegionModuleService,
  ISalesChannelModuleService,
  MedusaContainer,
} from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { MercurModules, SellerStatus } from "@mercurjs/types"

import { createSellerUser } from "../../../helpers/create-seller-user"
import {
  assignProductsToSeller,
  createVendorProduct,
} from "../../../helpers/create-product"
import {
  generatePublishableKey,
  generateStoreHeaders,
} from "../../../helpers/create-admin-user"

import ubidMerchandisingSweep from "../../../../apps/api/src/jobs/ubid-merchandising-sweep"

jest.setTimeout(300000)

const CURRENCY = "php"
const FIXTURE_LIST_PREFIX = "plist_fixture_c14_"

type Row = Record<string, string | number | null>
type Knexish = {
  raw: (sql: string, binds?: Record<string, unknown>) => Promise<{ rows: Row[] }>
}

const hourFromNow = (hours: number) =>
  new Date(Date.now() + hours * 3600000).toISOString()

medusaIntegrationTestRunner({
  testSuite: ({ getContainer, api }) => {
    describe("GET /store/ubid/prices — the public effective price", () => {
      let appContainer: MedusaContainer
      let knex: Knexish
      let storeHeaders: { headers: Record<string, string> }
      let salesChannel: { id: string }
      let seq = 0

      const approve = async (sellerId: string) => {
        const sellerModule = appContainer.resolve<{
          updateSellers: (input: { id: string; status: string }) => Promise<unknown>
        }>(MercurModules.SELLER)
        await sellerModule.updateSellers({ id: sellerId, status: SellerStatus.OPEN })
      }

      /** A seller with one product and one offer priced in PHP. */
      const seedOffer = async (opts: {
        label: string
        amount: number
        productId?: string
        variantId?: string
      }) => {
        const tag = `${opts.label}${++seq}${Date.now()}`
        const result = await createSellerUser(appContainer, {
          email: `c14-${tag.toLowerCase()}@example.test`,
          name: `TESTFIXTURE-C14 ${opts.label}`,
        })
        const sellerId = result.seller.id as string
        await approve(sellerId)
        const headers = result.headers

        const stockLocation = (
          await api.post(`/vendor/stock-locations`, { name: `WH${tag}` }, headers)
        ).data.stock_location

        await api.post(
          `/vendor/stock-locations/${stockLocation.id}/sales-channels`,
          { add: [salesChannel.id] },
          headers
        )

        let productId = opts.productId
        let variantId = opts.variantId
        if (!productId || !variantId) {
          const product = await createVendorProduct(api, headers, {
            title: `C14Prod${tag}`,
            sku: `C14V${tag}`,
          })
          await api.post(
            `/vendor/sales-channels/${salesChannel.id}/products`,
            { add: [product.id] },
            headers
          )
          await assignProductsToSeller(appContainer, sellerId, [product.id])
          productId = product.id
          variantId = product.variants[0].id
        } else {
          await assignProductsToSeller(appContainer, sellerId, [productId])
        }

        const shippingProfile = (
          await api.post(
            `/vendor/shipping-profiles`,
            { name: `SP${tag}`, type: "default" },
            headers
          )
        ).data.shipping_profile

        const offer = (
          await api.post(
            `/vendor/offers`,
            {
              sku: `C14OF${tag}`,
              variant_id: variantId,
              shipping_profile_id: shippingProfile.id,
              inventory_items: [
                {
                  title: `Inv${tag}`,
                  required_quantity: 1,
                  stock_levels: [
                    { location_id: stockLocation.id, stocked_quantity: 10 },
                  ],
                },
              ],
              prices: [{ amount: opts.amount, currency_code: CURRENCY }],
            },
            headers
          )
        ).data.offer

        return { sellerId, headers, offerId: offer.id as string, productId, variantId }
      }

      const basePriceIdOf = async (offerId: string): Promise<string> => {
        const { rows } = await knex.raw(
          `SELECT p.id
             FROM price p
             JOIN price_rule pr ON pr.price_id = p.id AND pr.attribute = 'offer_id'
                               AND pr.value = :o AND pr.deleted_at IS NULL
            WHERE p.deleted_at IS NULL AND p.price_list_id IS NULL
              AND p.currency_code = :cur
            LIMIT 1`,
          { o: offerId, cur: CURRENCY }
        )
        expect(rows[0]).toBeTruthy()
        return String(rows[0].id)
      }

      /**
       * A promotional price list carrying a price scoped to one offer — the
       * shape ADR-013 §2 decides a flash deal is. Written directly because the
       * seller write path (C-9 step 2) does not exist yet; the read layer under
       * test does not care who wrote the row.
       */
      const addDeal = async (opts: {
        offerId: string
        amount: number
        status?: string
        startsAt?: string | null
        endsAt?: string | null
        buyerScoped?: boolean
      }) => {
        const n = ++seq
        const listId = `${FIXTURE_LIST_PREFIX}${n}`
        await knex.raw(
          `INSERT INTO price_list
             (id, title, description, type, status, starts_at, ends_at, rules_count,
              created_at, updated_at)
           VALUES (:id, :id, 'C-14 wiring fixture', 'sale', :status, :starts, :ends,
                   :rules, now(), now())`,
          {
            id: listId,
            status: opts.status ?? "active",
            starts: opts.startsAt ?? null,
            ends: opts.endsAt ?? null,
            rules: opts.buyerScoped ? 1 : 0,
          }
        )

        if (opts.buyerScoped) {
          await knex.raw(
            `INSERT INTO price_list_rule
               (id, price_list_id, attribute, value, created_at, updated_at)
             VALUES (:id, :list, 'customer.groups.id', :val::jsonb, now(), now())`,
            {
              id: `plr_fixture_${n}`,
              list: listId,
              val: JSON.stringify(["cg_fixture_one_buyer"]),
            }
          )
        }

        const baseId = await basePriceIdOf(opts.offerId)
        const priceId = `price_fixture_c14_${n}`
        await knex.raw(
          `INSERT INTO price
             (id, title, price_set_id, currency_code, amount, raw_amount, rules_count,
              price_list_id, created_at, updated_at)
           SELECT :pid, 'C-14 fixture deal', p.price_set_id, p.currency_code, :amount,
                  jsonb_build_object('value', :amountText::text, 'precision', 20),
                  1, :list, now(), now()
             FROM price p WHERE p.id = :base`,
          {
            pid: priceId,
            amount: opts.amount,
            amountText: String(opts.amount),
            list: listId,
            base: baseId,
          }
        )
        await knex.raw(
          `INSERT INTO price_rule
             (id, value, priority, price_id, created_at, updated_at, attribute, operator)
           VALUES (:rid, :o, 0, :pid, now(), now(), 'offer_id', 'eq')`,
          { rid: `prule_fixture_c14_${n}`, o: opts.offerId, pid: priceId }
        )

        return { listId, priceId }
      }

      const clearDeals = async () => {
        await knex.raw(
          `DELETE FROM price_rule WHERE price_id IN
             (SELECT id FROM price WHERE price_list_id LIKE :pat)`,
          { pat: `${FIXTURE_LIST_PREFIX}%` }
        )
        await knex.raw(`DELETE FROM price WHERE price_list_id LIKE :pat`, {
          pat: `${FIXTURE_LIST_PREFIX}%`,
        })
        await knex.raw(`DELETE FROM price_list_rule WHERE price_list_id LIKE :pat`, {
          pat: `${FIXTURE_LIST_PREFIX}%`,
        })
        await knex.raw(`DELETE FROM price_list WHERE id LIKE :pat`, {
          pat: `${FIXTURE_LIST_PREFIX}%`,
        })
      }

      /**
       * Rewrite one price's history into the shape production is actually in:
       * a single BASELINE row and nothing else. 3,454 of the 3,454 live
       * `ubid_price_history` rows look like this, so this is the only branch
       * that executes today.
       */
      const reduceToBaselineOnly = async (priceId: string) => {
        await knex.raw(
          `ALTER TABLE ubid_price_history DISABLE TRIGGER ubid_ph_no_delete`
        )
        await knex.raw(`DELETE FROM ubid_price_history WHERE price_id = :p`, {
          p: priceId,
        })
        await knex.raw(
          `ALTER TABLE ubid_price_history ENABLE TRIGGER ubid_ph_no_delete`
        )
        await knex.raw(
          `INSERT INTO ubid_price_history
             (price_id, price_set_id, price_list_id, currency_code, amount_minor,
              rules_count, change_type, observed_at)
           SELECT id, price_set_id, price_list_id, currency_code,
                  round(amount * 100), rules_count, 'BASELINE', now()
             FROM price WHERE id = :p`,
          { p: priceId }
        )
      }

      const priceFor = async (offerId: string, currency: string = CURRENCY) => {
        const response = await api.get(
          `/store/ubid/prices?offer_id=${offerId}&currency_code=${currency}`,
          storeHeaders
        )
        expect(response.status).toEqual(200)
        return response.data
      }

      beforeAll(async () => {
        appContainer = getContainer()
        knex = appContainer.resolve<Knexish>(ContainerRegistrationKeys.PG_CONNECTION)

        // uBid's SQL migrations are not part of Medusa's migration run, so the
        // scratch database this harness builds does not have the recorder.
        const fs = require("fs")
        const path = require("path")
        await knex.raw(
          fs.readFileSync(
            path.join(__dirname, "../../../../ops/migrations/2026-09-04-ubid-price-history.sql"),
            "utf8"
          )
        )

        const scModule = appContainer.resolve<ISalesChannelModuleService>(
          Modules.SALES_CHANNEL
        )
        salesChannel = await scModule.createSalesChannels({ name: "C14 Channel" })

        const regionModule = appContainer.resolve<IRegionModuleService>(Modules.REGION)
        await regionModule.createRegions({
          name: "C14 Philippines",
          currency_code: CURRENCY,
          countries: ["ph"],
        })

        const apiKey = await generatePublishableKey(appContainer)
        storeHeaders = generateStoreHeaders({ publishableKey: apiKey })
        const link = appContainer.resolve(ContainerRegistrationKeys.LINK)
        await link.create({
          [Modules.API_KEY]: { publishable_key_id: apiKey.id },
          [Modules.SALES_CHANNEL]: { sales_channel_id: salesChannel.id },
        })
      })

      afterEach(async () => {
        await clearDeals()
      })

      describe("🔑 the positive control — a genuine in-window published deal", () => {
        it("prices the offer from the deal and substantiates the was/now pair", async () => {
          const seeded = await seedOffer({ label: "LIVE", amount: 2000 })
          const { listId } = await addDeal({
            offerId: seeded.offerId,
            amount: 1500,
            endsAt: hourFromNow(1),
          })

          const body = await priceFor(seeded.offerId)
          expect(body.prices).toHaveLength(1)
          const [price] = body.prices

          expect(price.amount_minor).toEqual(150000)
          expect(price.source).toEqual("PROMOTION")
          expect(price.price_list_id).toEqual(listId)
          expect(price.ends_at).toBeTruthy()
          expect(price.currency_code).toEqual(CURRENCY)

          // The offer was genuinely listed at 2000 and the recorder observed
          // it, so this strikethrough is backed by a price someone could have
          // paid — not by a seller-entered field.
          expect(price.was_minor).toEqual(200000)
          expect(price.discount_pct).toEqual(25)

          // The countdown runs on uBid's clock, not the device's.
          expect(Date.parse(body.server_now)).toBeGreaterThan(0)
        })

        it("rounds the percentage DOWN", async () => {
          const seeded = await seedOffer({ label: "ROUND", amount: 3000 })
          await addDeal({
            offerId: seeded.offerId,
            amount: 2000,
            endsAt: hourFromNow(1),
          })

          const [price] = (await priceFor(seeded.offerId)).prices
          expect(price.was_minor).toEqual(300000)
          expect(price.amount_minor).toEqual(200000)
          // 33.33% — never 34.
          expect(price.discount_pct).toEqual(33)
        })
      })

      describe("🔑 no strikethrough without recorded history", () => {
        it("prices a deal but shows NO was/−% when only a BASELINE exists", async () => {
          const seeded = await seedOffer({ label: "BASELINE", amount: 1999 })
          await reduceToBaselineOnly(await basePriceIdOf(seeded.offerId))
          await addDeal({
            offerId: seeded.offerId,
            amount: 1499,
            endsAt: hourFromNow(1),
          })

          const [price] = (await priceFor(seeded.offerId)).prices
          expect(price.amount_minor).toEqual(149900)
          expect(price.source).toEqual("PROMOTION")
          // This is the only branch that executes against today's data, and it
          // is the correct one: a BASELINE records where recording began, not
          // a price anyone was observed being offered.
          expect(price.was_minor).toBeUndefined()
          expect(price.discount_pct).toBeUndefined()
        })

        it("never returns the diagnostic reason to a buyer", async () => {
          const seeded = await seedOffer({ label: "QUIET", amount: 1200 })
          await reduceToBaselineOnly(await basePriceIdOf(seeded.offerId))

          const body = await priceFor(seeded.offerId)
          expect(body.prices[0].was_minor).toBeUndefined()
          expect(body.prices[0]).not.toHaveProperty("unsubstantiated_reason")
          expect(JSON.stringify(body)).not.toMatch(/BASELINE/)
        })
      })

      describe("🔑 the refusals", () => {
        it("an EXPIRED deal does not price the offer, though its status is still active", async () => {
          const seeded = await seedOffer({ label: "EXPIRED", amount: 2000 })
          await addDeal({
            offerId: seeded.offerId,
            amount: 900,
            status: "active",
            startsAt: hourFromNow(-2),
            endsAt: hourFromNow(-1),
          })

          const [price] = (await priceFor(seeded.offerId)).prices
          expect(price.amount_minor).toEqual(200000)
          expect(price.source).toEqual("BASE")
          expect(price.price_list_id).toBeNull()
          expect(price.ends_at).toBeNull()
        })

        it("a DRAFT list does not price the offer, however live its window", async () => {
          const seeded = await seedOffer({ label: "DRAFT", amount: 2000 })
          await addDeal({
            offerId: seeded.offerId,
            amount: 800,
            status: "draft",
            endsAt: hourFromNow(1),
          })

          const [price] = (await priceFor(seeded.offerId)).prices
          expect(price.amount_minor).toEqual(200000)
          expect(price.source).toEqual("BASE")
        })

        it("a deal that has not STARTED yet does not price the offer", async () => {
          const seeded = await seedOffer({ label: "FUTURE", amount: 2000 })
          await addDeal({
            offerId: seeded.offerId,
            amount: 700,
            startsAt: hourFromNow(1),
            endsAt: hourFromNow(5),
          })

          const [price] = (await priceFor(seeded.offerId)).prices
          expect(price.amount_minor).toEqual(200000)
          expect(price.source).toEqual("BASE")
        })

        it("🔑 a buyer-scoped rule-carrying list is NEVER surfaced publicly", async () => {
          const seeded = await seedOffer({ label: "SCOPED", amount: 2000 })
          await addDeal({
            offerId: seeded.offerId,
            amount: 500,
            endsAt: hourFromNow(1),
            buyerScoped: true,
          })

          const body = await priceFor(seeded.offerId)
          const [price] = body.prices
          expect(price.amount_minor).toEqual(200000)
          expect(price.source).toEqual("BASE")
          expect(price.price_list_id).toBeNull()
          // The negotiated amount must not appear anywhere in the payload.
          expect(JSON.stringify(body)).not.toMatch(/50000/)
        })

        it("a DEARER 'deal' never wins", async () => {
          const seeded = await seedOffer({ label: "DEARER", amount: 1000 })
          await addDeal({
            offerId: seeded.offerId,
            amount: 1800,
            endsAt: hourFromNow(1),
          })

          const [price] = (await priceFor(seeded.offerId)).prices
          expect(price.amount_minor).toEqual(100000)
          expect(price.source).toEqual("BASE")
        })

        it("does not bleed across currencies", async () => {
          const seeded = await seedOffer({ label: "CUR", amount: 2000 })
          await addDeal({
            offerId: seeded.offerId,
            amount: 1500,
            endsAt: hourFromNow(1),
          })

          const body = await priceFor(seeded.offerId, "eur")
          expect(body.prices).toHaveLength(0)
          expect(body.unpriced).toContain(seeded.offerId)
        })
      })

      describe("asking by product", () => {
        it("prices each seller's offer separately — one seller's deal leaves the other's price unmoved", async () => {
          const cheap = await seedOffer({ label: "SHAREDA", amount: 2000 })
          const dear = await seedOffer({
            label: "SHAREDB",
            amount: 2600,
            productId: cheap.productId,
            variantId: cheap.variantId,
          })
          await addDeal({
            offerId: dear.offerId,
            amount: 1800,
            endsAt: hourFromNow(1),
          })

          const response = await api.get(
            `/store/ubid/prices?product_id=${cheap.productId}&currency_code=${CURRENCY}`,
            storeHeaders
          )
          expect(response.status).toEqual(200)

          const byOffer: Record<string, Record<string, unknown>> = {}
          for (const p of response.data.prices) {
            byOffer[p.offer_id as string] = p
          }
          expect(byOffer[dear.offerId].amount_minor).toEqual(180000)
          expect(byOffer[dear.offerId].source).toEqual("PROMOTION")
          expect(byOffer[cheap.offerId].amount_minor).toEqual(200000)
          expect(byOffer[cheap.offerId].source).toEqual("BASE")
        })
      })

      describe("the request contract", () => {
        it("refuses a request with no currency", async () => {
          const err = await api
            .get(`/store/ubid/prices?offer_id=offer_whatever`, storeHeaders)
            .catch((e: { response?: { status: number } }) => e)
          expect(err.response?.status ?? err.status).toEqual(400)
        })

        it("refuses a request naming neither an offer nor a product", async () => {
          const err = await api
            .get(`/store/ubid/prices?currency_code=${CURRENCY}`, storeHeaders)
            .catch((e: { response?: { status: number } }) => e)
          expect(err.response?.status ?? err.status).toEqual(400)
        })
      })

      describe("the scheduled sweep", () => {
        it("demotes an expired-but-active list and leaves a live one alone", async () => {
          const seeded = await seedOffer({ label: "SWEEP", amount: 2000 })
          const expired = await addDeal({
            offerId: seeded.offerId,
            amount: 900,
            status: "active",
            startsAt: hourFromNow(-2),
            endsAt: hourFromNow(-1),
          })
          const live = await addDeal({
            offerId: seeded.offerId,
            amount: 1500,
            status: "active",
            endsAt: hourFromNow(1),
          })

          await ubidMerchandisingSweep(appContainer)

          const { rows } = await knex.raw(
            `SELECT id, status FROM price_list WHERE id IN (:a, :b)`,
            { a: expired.listId, b: live.listId }
          )
          const status = (id: string) =>
            rows.find((r) => r.id === id)?.status
          expect(status(expired.listId)).toEqual("draft")
          expect(status(live.listId)).toEqual("active")

          // Idempotent: a second pass finds nothing left to demote.
          await ubidMerchandisingSweep(appContainer)
          const after = await knex.raw(
            `SELECT count(*)::int c FROM price_list
              WHERE deleted_at IS NULL AND status = 'active'
                AND ends_at IS NOT NULL AND ends_at <= now()`
          )
          expect(after.rows[0].c).toEqual(0)
        })

        it("sweeping does not change what a buyer pays — the window already did", async () => {
          const seeded = await seedOffer({ label: "SWEEPSAFE", amount: 2000 })
          await addDeal({
            offerId: seeded.offerId,
            amount: 500,
            status: "active",
            startsAt: hourFromNow(-2),
            endsAt: hourFromNow(-1),
          })

          const before = (await priceFor(seeded.offerId)).prices[0]
          await ubidMerchandisingSweep(appContainer)
          const after = (await priceFor(seeded.offerId)).prices[0]

          expect(before.amount_minor).toEqual(200000)
          expect(after.amount_minor).toEqual(200000)
        })
      })
    })
  },
})
