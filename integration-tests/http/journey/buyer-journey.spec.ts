/**
 * ⛔⛔ NOT RUN. This file was written but NOT executed. The build host is shared
 * and other agents held the CPU budget for the whole window (load sat at 2.4-3.4
 * with up to 13 jest workers from two other runs), so no Medusa boot, build or
 * test was started by the agent that wrote it. The supervisor runs it:
 *
 *   cd integration-tests && TEST_TYPE=integration:http DB_PASSWORD=$(cat ~/.mercur_dbpass) \
 *     NODE_OPTIONS=--experimental-vm-modules npx jest --runInBand --forceExit \
 *     --testPathPatterns http/journey
 *
 * Nothing below has ever passed, and nothing below should be reported as passing
 * until it has. What WAS verified directly against the live database, with psql
 * rather than this harness, is listed at the end of this comment.
 */
/**
 * Phase 8 · ONE buyer journey, end to end, against the real HTTP surface.
 *
 *   browse a product → see real scarcity → add to cart → see a cart nudge →
 *   refuse a currency the seller never priced → check out → per-seller orders →
 *   an order-confirmation ROW in `notification`.
 *
 * Every step below is an HTTP request to a mounted Medusa route, not a library
 * call, and every number asserted is cross-checked against the row the database
 * actually holds. The `it` blocks are ORDERED and share state on purpose: a
 * journey is a sequence, and several assertions (carts_now before and after
 * completion, stock before and after a real order) only mean anything in order.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 🚨 THE HARNESS IS BUILT FROM THE LIVE SCHEMA, NOT FROM THE QUERIES.
 *
 * Four features shipped dead because their harnesses created only the tables
 * and columns their joins happened to name, so a query that was wrong against
 * production passed against the test database and its `catch` returned 0. This
 * spec runs against the schema Medusa's own migrations build, plus the two uBid
 * SQL migrations applied VERBATIM from `ops/migrations` — nothing is invented
 * here. The first describe block asserts the traps directly, so a harness that
 * drifts back to the invented shape fails loudly rather than silently:
 *
 *   · quantity and the order link live on `order_item` — `item_id`, `order_id`,
 *     `version`, `quantity`. `order_line_item` carries NEITHER.
 *   · the order-side link column is `order_line_item_id` on
 *     `order_order_line_item_offer_offer`, NOT `line_item_id`.
 *   · the CART-side link column really is `line_item_id` on
 *     `cart_line_item_offer_offer`. The asymmetry is the trap: a developer who
 *     "fixes" one to match the other breaks the other.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * ⛔ WHAT THIS SPEC DOES NOT PROVE.
 *
 * Subscriber DISCOVERY. The harness app root is `integration-tests/`, so Medusa
 * scans `integration-tests/src/subscribers` and never
 * `apps/api/src/subscribers`. The confirmation subscriber is therefore imported
 * and invoked directly here, with the payload the event bus is OBSERVED to
 * carry (captured from a real `order.placed` below) — so the payload parser,
 * the repo SQL and the notification module are all real, but the file-scan
 * wiring is not. `apps/api/src/subscribers/__tests__/order-confirmation-notify.unit.spec.ts`
 * is what asserts the event key.
 *
 * DELIVERY. No email provider is registered on the `email` channel in this
 * harness (and none is in production without credentials), so Medusa's
 * notification module writes the row inside a committed transaction, fails to
 * find a provider, and flips the row to `failure` in its `finally`. That is
 * fail-closed working as designed. The assertion is therefore on the ROW, never
 * on a delivery.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * ✅ VERIFIED WITHOUT THIS HARNESS (psql against the live database, and a
 * scratch database for the migrations). These are facts, not assumptions:
 *
 *   · `order_item` carries item_id / order_id / version / quantity;
 *     `order_line_item` carries NEITHER quantity NOR order_id.
 *   · `order_order_line_item_offer_offer` has `order_line_item_id`;
 *     `cart_line_item_offer_offer` has `line_item_id`. The asymmetry is real.
 *   · `ubid_engagement_flag` is exactly (config, enabled, key, updated_at) and
 *     every flag ships `false`.
 *   · both ops migrations apply cleanly and are self-contained (no FKs).
 *   · the price recorder turns 3000 → 2800 → 2000 into CREATED 300000,
 *     UPDATED 280000, UPDATED 200000, and the discount guard's reference for a
 *     current price of 200000 is 280000 — so the 28% in step 9 is the guard's
 *     arithmetic, confirmed in SQL, not this spec's guess.
 *   · `notification` has the columns step 8 selects, including the partial
 *     UNIQUE index on `idempotency_key` that makes the redelivery test mean
 *     something.
 */

import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import type {
  IRegionModuleService,
  ISalesChannelModuleService,
  MedusaContainer,
} from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { MercurModules, SellerStatus } from "@mercurjs/types"

import { createSellerUser } from "../../helpers/create-seller-user"
import { createCustomerUser } from "../../helpers/create-customer-user"
import { createVendorProduct } from "../../helpers/create-product"
import {
  generatePublishableKey,
  generateStoreHeaders,
} from "../../helpers/create-admin-user"

import orderConfirmationNotify from "../../../apps/api/src/subscribers/order-confirmation-notify"
import { orderConfirmationIdempotencyKey } from "../../../apps/api/src/lib/ubid-notifications/order-confirmation"
import { orderIdsFromEvent } from "../../../apps/api/src/lib/ubid-notifications/payload"

jest.setTimeout(600000)

/** Major units, exactly as `/vendor/offers` and `cart_line_item.unit_price` carry them. */
const PRICE_START = 3000
const PRICE_MID = 2800
const PRICE_END = 2000
/** `round(amount * 100)`, the minor-unit convention every uBid read uses. */
const minor = (major: number) => major * 100

/** At or under the `low_stock_badge` threshold, so the badge is genuinely true. */
const LOW_STOCK = 2
/** Comfortably over it, so the SAME surface must say nothing for this offer. */
const AMPLE_STOCK = 20
const THRESHOLD = 5

const BUYER_EMAIL = "journey-buyer@test.com"

type Row = Record<string, unknown>
type Knexish = {
  raw: (sql: string, binds?: Record<string, unknown>) => Promise<{ rows: Row[] }>
}

type Badge = {
  offer_id: string
  variant_id: string | null
  low_stock: number | null
  sold_24h: number | null
  carts_now: number | null
}

type SeededSeller = {
  sellerId: string
  headers: unknown
  offerId: string
  stockLocationId: string
}

medusaIntegrationTestRunner({
  testSuite: ({ getContainer, api }) => {
    describe("Phase 8 · the buyer journey, over HTTP", () => {
      let appContainer: MedusaContainer
      let knex: Knexish
      let storeHeaders: { headers: Record<string, string> }

      let usdRegionId: string
      let phpRegionId: string
      let salesChannelId: string

      let productId: string
      let variantId: string

      /** Seller A — stocked LOW. The positive control for every scarcity claim. */
      let sellerA: SeededSeller
      /** Seller B — stocked AMPLE. The negative control on the same product page. */
      let sellerB: SeededSeller
      /** Seller C — stock genuinely UNKNOWN. The `null is not 0` control. */
      let sellerC: SeededSeller

      /** The checkout cart. */
      let cartId: string
      /** A second, never-completed cart used for the price-drop nudge. */
      let nudgeCartId: string

      let orderIds: string[] = []
      /** Exactly what the bus was seen to carry on `order.placed`. */
      /**
       * EVERY `order.placed` payload the bus delivers, in arrival order.
       *
       * Not just the last one: more than one emitter can key this event, and
       * keeping only the most recent made a real array look like a single
       * object. Collecting them is also the only way the spec can SAY what
       * else fired.
       */
      const placedPayloads: unknown[] = []
      let stockBeforeCheckout = 0

      /**
       * Every response body the journey reads, kept so the final sweep can
       * re-walk all of them looking for a number nothing in the database backs.
       */
      const captured: Array<{ step: string; body: unknown }> = []
      const capture = (step: string, body: unknown) => {
        captured.push({ step, body })
        return body
      }

      let seq = 0

      const approve = async (sellerId: string) => {
        const sellerModule = appContainer.resolve<{
          updateSellers: (input: { id: string; status: string }) => Promise<unknown>
        }>(MercurModules.SELLER)
        await sellerModule.updateSellers({ id: sellerId, status: SellerStatus.OPEN })
      }

      /**
       * One approved seller with one offer on the SHARED product.
       *
       * `withShipping` builds the fulfillment set, service zone, provider and
       * shipping option a cart needs to complete. Seller C never sells, so it
       * is seeded without them — and that absence is itself part of the point:
       * a seller who cannot ship still appears on the product page, and the
       * scarcity surface must answer for its offer honestly.
       */
      const seedSeller = async (opts: {
        label: string
        stocked: number
        price: number
        withShipping: boolean
        createsProduct?: boolean
      }): Promise<SeededSeller> => {
        const tag = `${opts.label}${++seq}${Date.now()}`
        const result = await createSellerUser(appContainer, {
          email: `journey-${tag.toLowerCase()}@example.test`,
          name: `Journey ${opts.label}`,
        })
        const sellerId = result.seller.id as string
        await approve(sellerId)
        const headers = result.headers

        const stockLocation = (
          await api.post(`/vendor/stock-locations`, { name: `WH${tag}` }, headers)
        ).data.stock_location

        await api.post(
          `/vendor/stock-locations/${stockLocation.id}/sales-channels`,
          { add: [salesChannelId] },
          headers
        )

        const shippingProfile = (
          await api.post(
            `/vendor/shipping-profiles`,
            { name: `SP${tag}`, type: "default" },
            headers
          )
        ).data.shipping_profile

        if (opts.withShipping) {
          await api.post(
            `/vendor/stock-locations/${stockLocation.id}/fulfillment-sets`,
            { name: `FS${tag}`, type: "shipping" },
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
                name: `SZ${tag}`,
                geo_zones: [{ type: "country", country_code: "us" }],
              },
              headers
            )
          ).data.fulfillment_set.service_zones.find((z: any) => z.name === `SZ${tag}`)

          await api.post(
            `/vendor/stock-locations/${stockLocation.id}/fulfillment-providers`,
            { add: ["manual_manual"] },
            headers
          )
          await api.post(
            `/vendor/shipping-options`,
            {
              name: `Ship${tag}`,
              service_zone_id: serviceZone.id,
              shipping_profile_id: shippingProfile.id,
              provider_id: "manual_manual",
              price_type: "flat",
              type: { label: "Standard", description: "Standard", code: "standard" },
              prices: [{ currency_code: "usd", amount: 500 }],
              rules: [
                { attribute: "enabled_in_store", value: "true", operator: "eq" },
              ],
            },
            headers
          )
        }

        if (opts.createsProduct) {
          const product = await createVendorProduct(api, headers, {
            title: `Journey Product ${tag}`,
            sku: `JV-${tag}`,
          })
          productId = product.id
          variantId = product.variants[0].id
          await api.post(
            `/vendor/sales-channels/${salesChannelId}/products`,
            { add: [product.id] },
            headers
          )
        }

        const offer = (
          await api.post(
            `/vendor/offers`,
            {
              sku: `JOF-${tag}`,
              variant_id: variantId,
              shipping_profile_id: shippingProfile.id,
              inventory_items: [
                {
                  title: `Inv${tag}`,
                  required_quantity: 1,
                  stock_levels: [
                    {
                      location_id: stockLocation.id,
                      stocked_quantity: opts.stocked,
                    },
                  ],
                },
              ],
              prices: [{ amount: opts.price, currency_code: "usd" }],
            },
            headers
          )
        ).data.offer

        return {
          sellerId,
          headers,
          offerId: offer.id as string,
          stockLocationId: stockLocation.id as string,
        }
      }

      /** Sellable stock, read exactly the way `stockForOffer` reads it. */
      const stockOf = async (offerId: string): Promise<number | null> => {
        const { rows } = await knex.raw(
          `SELECT sum(il.stocked_quantity - il.reserved_quantity)::bigint AS available,
                  count(*)::int AS levels
             FROM offer_inventory_item oii
             JOIN inventory_level il ON il.inventory_item_id = oii.inventory_item_id
                                    AND il.deleted_at IS NULL
            WHERE oii.offer_id = :o AND oii.deleted_at IS NULL`,
          { o: offerId }
        )
        if (!rows[0] || Number(rows[0].levels ?? 0) === 0) {
          return null
        }
        return Number(rows[0].available ?? 0)
      }

      /**
       * Units ordered for an offer, over the LIVE order tables.
       *
       * Deliberately written here against `order_item` and
       * `order_line_item_id`, independently of the library, so the route's
       * number is corroborated by a second reading of the same rows rather than
       * by the same function twice.
       */
      const soldUnitsOf = async (offerId: string): Promise<number> => {
        const { rows } = await knex.raw(
          `SELECT COALESCE(sum(oi.quantity), 0)::bigint AS sold
             FROM order_order_line_item_offer_offer link
             JOIN order_item oi ON oi.item_id = link.order_line_item_id
             JOIN "order" o ON o.id = oi.order_id AND o.version = oi.version
                           AND o.deleted_at IS NULL AND o.canceled_at IS NULL
            WHERE link.offer_id = :o AND link.deleted_at IS NULL`,
          { o: offerId }
        )
        return Number(rows[0]?.sold ?? 0)
      }

      /** Live carts holding an offer, read the way `cartsHolding` reads it. */
      const cartsHoldingOf = async (offerId: string): Promise<number> => {
        const { rows } = await knex.raw(
          `SELECT count(DISTINCT cli.cart_id)::int AS carts
             FROM cart_line_item_offer_offer link
             JOIN cart_line_item cli ON cli.id = link.line_item_id
                                    AND cli.deleted_at IS NULL
             JOIN cart c ON c.id = cli.cart_id AND c.deleted_at IS NULL
                        AND c.completed_at IS NULL
            WHERE link.offer_id = :o AND link.deleted_at IS NULL
              AND c.updated_at >= now() - interval '48 hours'`,
          { o: offerId }
        )
        return Number(rows[0]?.carts ?? 0)
      }

      const basePriceIdOf = async (offerId: string): Promise<string> => {
        const { rows } = await knex.raw(
          `SELECT p.id
             FROM price p
             JOIN price_rule pr ON pr.price_id = p.id AND pr.attribute = 'offer_id'
                               AND pr.value = :o AND pr.deleted_at IS NULL
            WHERE p.deleted_at IS NULL AND p.price_list_id IS NULL
              AND p.currency_code = 'usd'
            LIMIT 1`,
          { o: offerId }
        )
        expect(rows[0]).toBeTruthy()
        return String(rows[0].id)
      }

      /**
       * Move a base price. The `ubid_price_history` recorder trigger turns this
       * into an observed `UPDATED` row — which is the ONLY thing the discount
       * guard will ever accept as a "was".
       */
      const moveBasePrice = async (priceId: string, amount: number) => {
        await knex.raw(
          `UPDATE price
              SET amount = :amount,
                  raw_amount = jsonb_build_object('value', :amountText::text, 'precision', 20),
                  updated_at = now()
            WHERE id = :id`,
          { amount, amountText: String(amount), id: priceId }
        )
      }

      const scarcityForProduct = async (): Promise<Badge[]> => {
        const res = await api.get(
          `/store/ubid/scarcity?product_id=${productId}`,
          storeHeaders
        )
        expect(res.status).toEqual(200)
        capture("scarcity", res.data)
        return res.data.badges as Badge[]
      }

      const badgeFor = (badges: Badge[], offerId: string): Badge => {
        const found = badges.find((b) => b.offer_id === offerId)
        expect(found).toBeTruthy()
        return found as Badge
      }

      const nudgesFor = async (id: string) => {
        const res = await api.get(
          `/store/ubid/cart-nudges?cart_id=${id}`,
          storeHeaders
        )
        expect(res.status).toEqual(200)
        capture("cart-nudges", res.data)
        return res.data.nudges as Array<Record<string, unknown>>
      }

      const addLine = (cart: string, offerId: string) =>
        api
          .post(
            `/store/carts/${cart}/line-items`,
            { offer_id: offerId, quantity: 1 },
            storeHeaders
          )
          .catch((e: any) => e.response)

      const createCart = async (regionId: string, currency: string) =>
        (
          await api.post(
            `/store/carts`,
            {
              region_id: regionId,
              sales_channel_id: salesChannelId,
              currency_code: currency,
            },
            storeHeaders
          )
        ).data.cart

      // ───────────────────────────────────────────────────────────────────
      beforeAll(async () => {
        appContainer = getContainer()
        knex = appContainer.resolve<Knexish>(ContainerRegistrationKeys.PG_CONNECTION)

        // uBid's SQL migrations are not part of Medusa's migration run, so the
        // scratch database this harness builds has neither the price recorder
        // nor the engagement flags. They are applied VERBATIM from the files
        // production applies — the harness must never hand-roll a table.
        const fs = require("fs")
        const path = require("path")
        for (const file of [
          "2026-09-04-ubid-price-history.sql",
          "2026-12-25-ubid-engagement.sql",
        ]) {
          await knex.raw(
            fs.readFileSync(
              path.join(__dirname, "../../../ops/migrations", file),
              "utf8"
            )
          )
        }

        // Flags ship OFF. Turn on exactly the three surfaces this journey walks,
        // with the thresholds the assertions below reason from. `min_sold_24h`
        // and `min_carts` are lowered to 1 because a journey places ONE order:
        // the production default of 3 is a suppression rule, and suppression is
        // asserted separately by the offers this journey leaves alone.
        await knex.raw(
          `UPDATE ubid_engagement_flag
              SET enabled = true, config = :cfg::jsonb, updated_at = now()
            WHERE key = 'low_stock_badge'`,
          { cfg: JSON.stringify({ threshold: THRESHOLD }) }
        )
        await knex.raw(
          `UPDATE ubid_engagement_flag
              SET enabled = true, config = :cfg::jsonb, updated_at = now()
            WHERE key = 'social_proof'`,
          { cfg: JSON.stringify({ min_sold_24h: 1, min_carts: 1 }) }
        )
        await knex.raw(
          `UPDATE ubid_engagement_flag SET enabled = true, updated_at = now()
            WHERE key = 'cart_nudges'`
        )

        const scModule = appContainer.resolve<ISalesChannelModuleService>(
          Modules.SALES_CHANNEL
        )
        salesChannelId = (
          await scModule.createSalesChannels({ name: "Journey Channel" })
        ).id

        const regionModule = appContainer.resolve<IRegionModuleService>(Modules.REGION)
        usdRegionId = (
          await regionModule.createRegions({
            name: "Journey United States",
            currency_code: "usd",
            countries: ["us"],
          })
        ).id
        phpRegionId = (
          await regionModule.createRegions({
            name: "Journey Philippines",
            currency_code: "php",
            countries: ["ph"],
          })
        ).id

        const link = appContainer.resolve(ContainerRegistrationKeys.LINK)
        await link.create({
          [Modules.REGION]: { region_id: usdRegionId },
          [Modules.PAYMENT]: { payment_provider_id: "pp_system_default" },
        })

        const customer = await createCustomerUser(appContainer, {
          email: BUYER_EMAIL,
          first_name: "Journey",
          last_name: "Buyer",
        })
        const apiKey = await generatePublishableKey(appContainer)
        const base = generateStoreHeaders({ publishableKey: apiKey })
        storeHeaders = {
          headers: { ...base.headers, ...customer.headers.headers },
        }
        await link.create({
          [Modules.API_KEY]: { publishable_key_id: apiKey.id },
          [Modules.SALES_CHANNEL]: { sales_channel_id: salesChannelId },
        })

        // One product, three sellers' offers on it — the marketplace shape the
        // scarcity surface actually has to answer for.
        sellerA = await seedSeller({
          label: "A",
          stocked: LOW_STOCK,
          price: PRICE_START,
          withShipping: true,
          createsProduct: true,
        })
        sellerB = await seedSeller({
          label: "B",
          stocked: AMPLE_STOCK,
          price: PRICE_START,
          withShipping: true,
        })
        sellerC = await seedSeller({
          label: "C",
          stocked: LOW_STOCK,
          price: PRICE_START,
          withShipping: false,
        })

        // Seller C's stock becomes UNKNOWN: its inventory levels are withdrawn
        // the way Medusa withdraws anything — a soft delete. `stockForOffer`
        // then finds zero LEVELS, which is not the same fact as zero STOCK.
        await knex.raw(
          `UPDATE inventory_level il
              SET deleted_at = now()
            WHERE il.deleted_at IS NULL
              AND il.inventory_item_id IN (
                    SELECT inventory_item_id FROM offer_inventory_item
                     WHERE offer_id = :o AND deleted_at IS NULL)`,
          { o: sellerC.offerId }
        )

        // Subscribed before anything is placed, so the payload asserted later is
        // the one the bus was OBSERVED to carry rather than one this spec made up.
        const eventBus = appContainer.resolve<{
          subscribe: (event: string, handler: (data: unknown) => Promise<void>) => void
        }>(Modules.EVENT_BUS)
        eventBus.subscribe("order.placed", async (data: unknown) => {
          const payload = (data as { data?: unknown })?.data ?? data
          placedPayloads.push(payload)
        })
      })

      // ─────────────────────────────────────────────────────────────────────
      describe("🚨 the harness matches the LIVE schema", () => {
        it("order quantity is on order_item, and the order link column is order_line_item_id", async () => {
          const cols = async (table: string) => {
            const { rows } = await knex.raw(
              `SELECT column_name FROM information_schema.columns
                WHERE table_name = :t ORDER BY column_name`,
              { t: table }
            )
            return rows.map((r) => String(r.column_name))
          }

          expect(await cols("order_item")).toEqual(
            expect.arrayContaining(["item_id", "order_id", "version", "quantity"])
          )
          expect(await cols("order_order_line_item_offer_offer")).toEqual(
            expect.arrayContaining(["order_line_item_id", "offer_id"])
          )

          // ⛔ The invented shape that made four features ship dead. If any of
          // these becomes true the harness has drifted and every "N sold"
          // assertion in this file is worthless.
          const orderLineItem = await cols("order_line_item")
          expect(orderLineItem.length).toBeGreaterThan(0) // the table does exist…
          expect(orderLineItem).not.toContain("quantity") // …it just has neither
          expect(orderLineItem).not.toContain("order_id")
          expect(await cols("order_order_line_item_offer_offer")).not.toContain(
            "line_item_id"
          )

          // 🔑 And the asymmetry, stated so nobody "fixes" it: the CART-side
          // link really is `line_item_id`. The two tables disagree on purpose.
          expect(await cols("cart_line_item_offer_offer")).toEqual(
            expect.arrayContaining(["line_item_id", "offer_id"])
          )
          expect(await cols("cart_line_item_offer_offer")).not.toContain(
            "cart_line_item_id"
          )
        })

        it("the three flags this journey walks are ON, with the config its assertions assume", async () => {
          // Fail-closed flags make a silent read failure look exactly like a
          // switched-off feature, so the harness states its own premise.
          const { rows } = await knex.raw(
            `SELECT key, enabled, config FROM ubid_engagement_flag
              WHERE key IN ('low_stock_badge','social_proof','cart_nudges')
              ORDER BY key`
          )
          expect(rows).toHaveLength(3)
          const byKey = new Map(rows.map((r) => [String(r.key), r]))
          expect(byKey.get("cart_nudges")!.enabled).toBe(true)
          expect(byKey.get("low_stock_badge")!.enabled).toBe(true)
          expect(byKey.get("social_proof")!.enabled).toBe(true)
          expect(byKey.get("low_stock_badge")!.config).toEqual({
            threshold: THRESHOLD,
          })
          expect(byKey.get("social_proof")!.config).toEqual({
            min_sold_24h: 1,
            min_carts: 1,
          })
        })

        it("the engagement flags and the price recorder are the migrations' tables, not invented ones", async () => {
          const { rows: flagCols } = await knex.raw(
            `SELECT column_name FROM information_schema.columns
              WHERE table_name = 'ubid_engagement_flag' ORDER BY column_name`
          )
          expect(flagCols.map((r) => String(r.column_name))).toEqual([
            "config",
            "enabled",
            "key",
            "updated_at",
          ])

          const { rows: hist } = await knex.raw(
            `SELECT column_name FROM information_schema.columns
              WHERE table_name = 'ubid_price_history'`
          )
          expect(hist.map((r) => String(r.column_name))).toEqual(
            expect.arrayContaining([
              "price_id",
              "amount_minor",
              "change_type",
              "observed_at",
            ])
          )
        })
      })

      // ─────────────────────────────────────────────────────────────────────
      /**
       * ⛔ ONE test, deliberately.
       *
       * `medusaIntegrationTestRunner` SNAPSHOTS the database after `beforeAll`
       * and RESTORES it from that template before every single `it`
       * (`@medusajs/test-utils/dist/medusa-test-runner.js` L179-199). Fixtures
       * built in `beforeAll` therefore survive into every test, but anything a
       * test itself creates — a cart, an order, a notification row — is gone
       * before the next one starts.
       *
       * Written as ten `it` blocks this journey failed in five places at once,
       * and every one of them looked like a product bug: the cart "did not
       * exist" (404 from the cart query graph), carts_now was null, the nudge
       * list was empty, no order link row existed, "N sold" was 0. All five
       * were one fact — the cart had been restored away between steps. A
       * journey is one sequence and has to be one test; splitting it is how a
       * harness invents five bugs that are not there.
       *
       * The step boundaries below are the former `describe`/`it` names, and
       * each step keeps its own scope block so it reads as it did before.
       */
      it("browses, sees real scarcity, carts, is nudged, is refused a currency, checks out, and is confirmed", async () => {

        // ═════════════════════════════════════════════════════════
        // 1 · browse the product
        // ═════════════════════════════════════════════════════════
        // ── the store serves the product and the shared variant the three offers sit on
        {
            const res = await api.get(
              `/store/products/${productId}?region_id=${usdRegionId}`,
              storeHeaders
            )
            expect(res.status).toEqual(200)
            capture("product", res.data)

            expect(res.data.product.id).toEqual(productId)
            expect(res.data.product.variants.map((v: any) => v.id)).toContain(variantId)
        }


        // ═════════════════════════════════════════════════════════
        // 2 · the scarcity the database actually supports
        // ═════════════════════════════════════════════════════════
        // ── says the true number where it knows it, and NULL — never 0 — where it does not
        {
            const badges = await scarcityForProduct()

            // All three sellers are open, so the product page speaks for all three.
            const ids = badges.map((b) => b.offer_id).sort()
            expect(ids).toEqual(
              [sellerA.offerId, sellerB.offerId, sellerC.offerId].sort()
            )
            for (const badge of badges) {
              expect(badge.variant_id).toEqual(variantId)
            }

            const a = badgeFor(badges, sellerA.offerId)
            const b = badgeFor(badges, sellerB.offerId)
            const c = badgeFor(badges, sellerC.offerId)

            // 🔑 POSITIVE CONTROL. A real, low, known stock level is reported, and
            // it is exactly the number the inventory rows hold — not a floor, not
            // a rounded "a few left".
            stockBeforeCheckout = (await stockOf(sellerA.offerId)) as number
            expect(stockBeforeCheckout).toEqual(LOW_STOCK)
            expect(a.low_stock).toEqual(stockBeforeCheckout)

            // Known, but above the threshold: the surface says NOTHING. Suppressed
            // is not the same as unknown, and neither is 0.
            expect(await stockOf(sellerB.offerId)).toEqual(AMPLE_STOCK)
            expect(b.low_stock).toBeNull()

            // 🔑 THE NULL-IS-NOT-0 CONTROL. Seller C has no inventory level at
            // all, so stock is UNKNOWN. "Only 0 left" on a page still selling the
            // item is a lie of a different shape, and a failed read treated as
            // plenty is the same lie inverted.
            expect(await stockOf(sellerC.offerId)).toBeNull()
            expect(c.low_stock).toBeNull()
            expect(c.low_stock).not.toEqual(0)

            // Nothing has been ordered or carted yet, so the social numbers are
            // all genuinely below their minimum and all suppressed.
            for (const badge of badges) {
              expect(badge.sold_24h).toBeNull()
              expect(badge.carts_now).toBeNull()
            }
        }


        // ═════════════════════════════════════════════════════════
        // 3 · add to cart
        // ═════════════════════════════════════════════════════════
        // ── adds both sellable offers at exactly the price their sellers set
        {
            cartId = (await createCart(usdRegionId, "usd")).id

            const first = await addLine(cartId, sellerA.offerId)
            expect(first.status).toEqual(200)
            const second = await addLine(cartId, sellerB.offerId)
            expect(second.status).toEqual(200)
            capture("cart", second.data)

            const items = second.data.cart.items
            expect(items).toHaveLength(2)
            for (const item of items) {
              expect(item.variant_id).toEqual(variantId)
              expect(item.unit_price).toEqual(PRICE_START)
            }

            // The cart-side link is what every nudge and every carts_now read
            // depends on. Asserted on the column the live schema actually has.
            const { rows } = await knex.raw(
              `SELECT link.offer_id
                 FROM cart_line_item_offer_offer link
                 JOIN cart_line_item cli ON cli.id = link.line_item_id
                WHERE cli.cart_id = :c AND link.deleted_at IS NULL`,
              { c: cartId }
            )
            expect(rows.map((r) => String(r.offer_id)).sort()).toEqual(
              [sellerA.offerId, sellerB.offerId].sort()
            )
        }

        // ── a LIVE cart now counts toward carts_now — for the offers it holds, and only those
        {
            // Corroborated first, so a failure says whether the ROWS or the
            // ROUTE is wrong rather than leaving both suspects.
            expect(await cartsHoldingOf(sellerA.offerId)).toEqual(1)
            expect(await cartsHoldingOf(sellerB.offerId)).toEqual(1)

            const badges = await scarcityForProduct()
            expect(badgeFor(badges, sellerA.offerId).carts_now).toEqual(1)
            expect(badgeFor(badges, sellerB.offerId).carts_now).toEqual(1)
            // Never added to any cart. Zero carts is a known zero, and a known
            // zero below the minimum is suppressed, not published as "0 people".
            expect(badgeFor(badges, sellerC.offerId).carts_now).toBeNull()
        }


        // ═════════════════════════════════════════════════════════
        // 4 · the cart nudge appears only where it is genuinely true
        // ═════════════════════════════════════════════════════════
        // ── nudges the LOW line and says nothing about the ample one
        {
            const nudges = await nudgesFor(cartId)

            // Exactly one nudge, for exactly one line. Both lines are the same
            // product at the same price from two sellers; only one is scarce.
            expect(nudges).toHaveLength(1)
            expect(nudges[0]).toMatchObject({
              kind: "low_stock",
              offer_id: sellerA.offerId,
              variant_id: variantId,
              quantity: 1,
              remaining: LOW_STOCK,
            })
            expect(nudges[0].remaining).toEqual(await stockOf(sellerA.offerId))

            // No price moved, so there is nothing to say about price — and in
            // particular no percentage.
            for (const nudge of nudges) {
              expect(nudge).not.toHaveProperty("discount_pct")
              expect(nudge).not.toHaveProperty("was_minor")
            }
        }

        // ── says nothing at all about a cart it was not asked about, and refuses a request with no cart
        {
            const empty = (await createCart(usdRegionId, "usd")).id
            expect(await nudgesFor(empty)).toEqual([])

            const bad = await api
              .get(`/store/ubid/cart-nudges`, storeHeaders)
              .catch((e: any) => e.response)
            expect(bad.status).toEqual(400)
        }


        // ═════════════════════════════════════════════════════════
        // 5 · a currency the seller never priced is REFUSED, not repaired (F-27)
        // ═════════════════════════════════════════════════════════
        // ── answers 400 — not 500 — and leaves the cart empty
        {
            const phpCart = await createCart(phpRegionId, "php")

            const response = await addLine(phpCart.id, sellerA.offerId)
            capture("php-refusal", response.data)

            // The whole regression: this was a TypeError in core-flows'
            // prepare-variants step, surfaced to the storefront as a 500.
            expect(response.status).toEqual(400)
            expect(response.status).not.toEqual(500)
            expect(response.data.message).toContain(sellerA.offerId)
            expect(response.data.message).toContain("PHP")

            // Refused, not repaired: no substitute price, no currency fallback,
            // no conversion — and nothing priced into the cart on the way out.
            const after = (await api.get(`/store/carts/${phpCart.id}`, storeHeaders))
              .data.cart
            expect(after.items ?? []).toHaveLength(0)
            expect(after.currency_code).toEqual("php")
        }


        // ═════════════════════════════════════════════════════════
        // 6 · check out
        // ═════════════════════════════════════════════════════════
        // ── completes the cart into ONE order per seller
        {
            const address = {
              first_name: "Journey",
              last_name: "Buyer",
              address_1: "123 Main St",
              city: "New York",
              country_code: "us",
              postal_code: "10001",
            }
            const addressed = await api
              .post(
                `/store/carts/${cartId}`,
                {
                  email: BUYER_EMAIL,
                  shipping_address: address,
                  billing_address: address,
                },
                storeHeaders
              )
              .catch((e: any) => e.response)
            // Surfaced rather than thrown: an opaque AxiosError here says nothing
            // about WHY the buyer could not give their address.
            expect(
              `${addressed.status} ${JSON.stringify(addressed.data)}`
            ).toMatch(/^200 /)

            const options = Object.values(
              (
                await api.get(
                  `/store/shipping-options?cart_id=${cartId}`,
                  storeHeaders
                )
              ).data.shipping_options as Record<string, any[]>
            ).flat()
            // One shipping option per seller — the split is already visible here.
            expect(options.length).toBeGreaterThanOrEqual(2)
            for (const option of options) {
              await api.post(
                `/store/carts/${cartId}/shipping-methods`,
                { option_id: option.id },
                storeHeaders
              )
            }

            const paymentCollection = (
              await api.post(
                `/store/payment-collections`,
                { cart_id: cartId },
                storeHeaders
              )
            ).data.payment_collection
            await api.post(
              `/store/payment-collections/${paymentCollection.id}/payment-sessions`,
              { provider_id: "pp_system_default" },
              storeHeaders
            )

            const completed = await api.post(
              `/store/carts/${cartId}/complete`,
              {},
              storeHeaders
            )
            expect(completed.status).toEqual(200)
            capture("complete", completed.data)

            const query = appContainer.resolve(ContainerRegistrationKeys.QUERY)
            const { data: groups } = await query.graph({
              entity: "order_group",
              filters: { id: completed.data.order_group.id },
              fields: ["id", "orders.id"],
            })
            orderIds = ((groups[0] as any).orders as Array<{ id: string }>).map(
              (o) => o.id
            )

            // 🔑 PER-SELLER ORDERS. Two sellers in one cart, two orders out, and
            // each order belongs to exactly one of them.
            expect(orderIds).toHaveLength(2)
            const { rows: sellerLinks } = await knex.raw(
              `SELECT order_id, seller_id FROM order_order_seller_seller
                WHERE order_id = ANY(:ids) AND deleted_at IS NULL`,
              { ids: orderIds }
            )
            expect(sellerLinks).toHaveLength(2)
            expect(sellerLinks.map((r) => String(r.seller_id)).sort()).toEqual(
              [sellerA.sellerId, sellerB.sellerId].sort()
            )
            expect(new Set(sellerLinks.map((r) => String(r.order_id))).size).toEqual(2)
        }

        // ── the order link lands on order_line_item_id, and the quantity on order_item
        {
            const { rows } = await knex.raw(
              `SELECT link.offer_id, oi.quantity, oi.order_id, oi.version
                 FROM order_order_line_item_offer_offer link
                 JOIN order_item oi ON oi.item_id = link.order_line_item_id
                WHERE link.offer_id = ANY(:offers) AND link.deleted_at IS NULL`,
              { offers: [sellerA.offerId, sellerB.offerId] }
            )
            expect(rows).toHaveLength(2)
            for (const row of rows) {
              expect(Number(row.quantity)).toEqual(1)
              expect(orderIds).toContain(String(row.order_id))
            }
        }


        // ═════════════════════════════════════════════════════════
        // 7 · the product page now reflects a real order
        // ═════════════════════════════════════════════════════════
        // ── reports units genuinely sold and stock genuinely consumed, and stops counting a completed cart
        {
            const badges = await scarcityForProduct()
            const a = badgeFor(badges, sellerA.offerId)
            const b = badgeFor(badges, sellerB.offerId)
            const c = badgeFor(badges, sellerC.offerId)

            // 🚨 THE ASSERTION THIS WHOLE SPEC EXISTS FOR. `soldSince` once threw
            // on every call against the real schema while its `catch` returned 0,
            // so "N sold" was silently and permanently zero. One real order has
            // been placed, so it is exactly 1 — corroborated by a second,
            // independent read of `order_item` through `order_line_item_id`.
            expect(await soldUnitsOf(sellerA.offerId)).toEqual(1)
            expect(a.sold_24h).toEqual(1)
            expect(b.sold_24h).toEqual(1)

            // Nothing was ever ordered from seller C. Zero is known, below the
            // minimum, and therefore suppressed rather than published.
            expect(await soldUnitsOf(sellerC.offerId)).toEqual(0)
            expect(c.sold_24h).toBeNull()

            // Real stock moved, by exactly the one unit a real order consumed.
            const after = (await stockOf(sellerA.offerId)) as number
            expect(after).toEqual(stockBeforeCheckout - 1)
            expect(a.low_stock).toEqual(after)

            // The cart is now an order. A completed cart is not somebody holding
            // the item, so carts_now falls back to suppressed — not to 0.
            expect(a.carts_now).toBeNull()
            expect(b.carts_now).toBeNull()
        }


        // ═════════════════════════════════════════════════════════
        // 8 · the order confirmation ROW
        // ═════════════════════════════════════════════════════════
        // ── the bus carried an order.placed naming BOTH order ids, one delivery per order
        {
            // 🚨 CORRECTED AGAINST THE REAL BUS, 2026-12-25. This block used to
            // demand that ONE delivery carry an ARRAY of both orders. It cannot:
            // the workflow does hand `emitEventStep` an array
            // (`complete-cart-with-split-orders.ts` L563-566), but the STEP FANS
            // IT OUT before it reaches the bus —
            //   `const dataArray = Array.isArray(data_) ? data_ : [data_]`
            //   `const message = dataArray.map((dt) => ({ name, data: dt, … }))`
            //   `await eventBus.emit(message)`
            // (`@medusajs/core-flows/dist/common/steps/emit-event.js`, 2.18.0).
            // So a two-seller cart emits `order.placed` TWICE, each carrying a
            // single `{ id }` — which is exactly what the run observes, and what
            // the server log's two "Processing order.placed" lines say.
            //
            // The guarantee asserted is unchanged and in fact TIGHTER than the
            // array version: the deliveries together must name the WHOLE split
            // and nothing else. Medusa's own confirmation subscriber still
            // cannot fire here — it keys `order.created`, emitted nowhere in
            // this monorepo.
            const deadline = Date.now() + 20000
            while (placedPayloads.length < orderIds.length && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 250))
            }
            // Reported as text, so a wrong shape names itself instead of
            // failing as a bare `false`.
            expect(
              `${placedPayloads.length} ${JSON.stringify(placedPayloads)}`
            ).not.toMatch(/^0 /)

            // Read through the ONE parser production reads it with, so a payload
            // shape this build stops emitting breaks here rather than silently
            // confirming nothing.
            const deliveredIds = placedPayloads.flatMap((p) => orderIdsFromEvent(p))
            expect(
              `delivered=${JSON.stringify(deliveredIds)} raw=${JSON.stringify(placedPayloads)}`
            ).not.toMatch(/^delivered=\[\]/)

            // 🔑 THE DELIVERIES COVER THE WHOLE SPLIT AND NAME NOTHING ELSE. A
            // missing id is a buyer who never hears about their order; a stray
            // id would mean the event is not a reliable trigger for anything
            // buyer-facing.
            expect(Array.from(new Set(deliveredIds)).sort()).toEqual(
              [...orderIds].sort()
            )
            for (const id of deliveredIds) {
              expect(orderIds).toContain(id)
            }
        }

        // ── writes one confirmation row per order, and fails CLOSED with no provider
        {
            // ⛔ Invoked directly: the harness app root does not scan
            // `apps/api/src/subscribers`. The payloads REPLAYED here are the
            // ones the bus was observed to carry above — one delivery per order,
            // because `emitEventStep` fans the array out — so the parser, the
            // repo SQL and the notification module are all the production ones.
            // The fallback exists only so that a flaky bus cannot take the ROW
            // assertion — the point of this block — down with it; the test above
            // is what holds the bus to its shape.
            //
            // `createNotifications` writes the rows in a committed transaction
            // BEFORE attempting delivery, then raises NOT_FOUND because no
            // provider is registered on the `email` channel. The throw is the
            // fail-closed behaviour, not a failure of the test.
            const deliveries: unknown[] = placedPayloads.length
              ? [...placedPayloads]
              : orderIds.map((id) => ({ id }))

            for (const data of deliveries) {
              await expect(
                orderConfirmationNotify({
                  event: { name: "order.placed", data } as any,
                  container: appContainer,
                } as any)
              ).rejects.toBeTruthy()
            }

            const { rows } = await knex.raw(
              `SELECT resource_id, "to", channel, template, status, provider_id,
                      idempotency_key, receiver_id, data
                 FROM notification
                WHERE resource_type = 'order' AND resource_id = ANY(:ids)
                  AND deleted_at IS NULL
                ORDER BY resource_id`,
              { ids: orderIds }
            )

            expect(rows).toHaveLength(2)
            for (const row of rows) {
              expect(String(row.to)).toEqual(BUYER_EMAIL)
              expect(String(row.channel)).toEqual("email")
              expect(String(row.template)).toEqual("ubid-order-confirmation")
              // 🔑 The row is the audit trail of a confirmation uBid DECIDED to
              // send. It is recorded as a failure precisely because no provider
              // was reachable — nothing is reported as delivered.
              expect(String(row.status)).toEqual("failure")
              expect(row.provider_id).toBeNull()
              expect(String(row.idempotency_key)).toEqual(
                orderConfirmationIdempotencyKey(String(row.resource_id))
              )
            }

            // Every total in the message is the order's own, not a recomputation.
            for (const row of rows) {
              const data = row.data as {
                total_minor: number
                currency_code: string
                sellers: Array<{ seller_id: string; subtotal_minor: number }>
              }
              expect(data.currency_code).toEqual("usd")
              // Read the way `loadOrderConfirmationFacts` reads it: the RAW value
              // first, then the plain one. `current_order_total` is deliberately
              // not consulted — it moves with later edits and would make a
              // confirmation disagree with itself on a replay.
              const { rows: totals } = await knex.raw(
                `SELECT round(
                          COALESCE(
                            (sm.totals->'raw_original_order_total'->>'value')::numeric,
                            (sm.totals->>'original_order_total')::numeric
                          ) * 100)::bigint AS minor
                   FROM order_summary sm
                  WHERE sm.order_id = :o AND sm.deleted_at IS NULL
                  ORDER BY sm.version DESC LIMIT 1`,
                { o: String(row.resource_id) }
              )
              expect(Number(data.total_minor)).toEqual(Number(totals[0].minor))
              // One seller per order, which is what "per-seller orders" means
              // once it reaches the buyer's inbox.
              expect(data.sellers).toHaveLength(1)
              expect(
                [sellerA.sellerId, sellerB.sellerId]
              ).toContain(data.sellers[0].seller_id)
            }
        }

        // ── a redelivered order.placed writes no second row
        {
            // The SAME deliveries again, exactly as a Redis bus redelivery would
            // hand them over.
            const replayed: unknown[] = placedPayloads.length
              ? [...placedPayloads]
              : orderIds.map((id) => ({ id }))
            for (const data of replayed) {
              await expect(
                orderConfirmationNotify({
                  event: { name: "order.placed", data } as any,
                  container: appContainer,
                } as any)
              ).rejects.toBeTruthy()
            }

            const { rows } = await knex.raw(
              `SELECT count(*)::int AS n FROM notification
                WHERE resource_type = 'order' AND resource_id = ANY(:ids)
                  AND deleted_at IS NULL`,
              { ids: orderIds }
            )
            // Keyed on the order id alone, so the Redis bus redelivering the
            // event resolves to the row already written.
            expect(Number(rows[0].n)).toEqual(2)
        }


        // ═════════════════════════════════════════════════════════
        // 9 · no percentage the discount guard did not produce
        // ═════════════════════════════════════════════════════════
        // ── the 'was' is the guard's lowest recorded price above today's — never the cart's own number
        {
            // A fresh cart at the CURRENT price, then two real price moves.
            nudgeCartId = (await createCart(usdRegionId, "usd")).id
            const added = await addLine(nudgeCartId, sellerA.offerId)
            expect(added.status).toEqual(200)
            expect(added.data.cart.items[0].unit_price).toEqual(PRICE_START)

            const priceId = await basePriceIdOf(sellerA.offerId)
            await moveBasePrice(priceId, PRICE_MID)
            await moveBasePrice(priceId, PRICE_END)

            // The recorder trigger turned those into OBSERVED rows. A BASELINE
            // would never be eligible as a "was", so there must be none here —
            // this price's history begins at a real CREATED event.
            const { rows: history } = await knex.raw(
              `SELECT amount_minor, change_type FROM ubid_price_history
                WHERE price_id = :p ORDER BY observed_at ASC, id ASC`,
              { p: priceId }
            )
            expect(history.map((r) => Number(r.amount_minor))).toEqual(
              expect.arrayContaining([
                minor(PRICE_START),
                minor(PRICE_MID),
                minor(PRICE_END),
              ])
            )
            for (const row of history) {
              expect(String(row.change_type)).not.toEqual("BASELINE")
            }

            // The guard's rule, read independently: the LOWEST observed amount
            // strictly above today's. Asserted from the rows rather than assumed,
            // so an extra recorded row cannot quietly change what "was" means.
            const { rows: ref } = await knex.raw(
              `SELECT amount_minor FROM ubid_price_history
                WHERE price_id = :p AND change_type <> 'BASELINE'
                  AND amount_minor IS NOT NULL AND amount_minor > :current
                ORDER BY amount_minor ASC, observed_at ASC LIMIT 1`,
              { p: priceId, current: minor(PRICE_END) }
            )
            expect(Number(ref[0].amount_minor)).toEqual(minor(PRICE_MID))

            const nudges = await nudgesFor(nudgeCartId)
            const dropped = nudges.find((n) => n.kind === "price_dropped")
            expect(dropped).toBeTruthy()

            // 🔑 THE DISCRIMINATING ASSERTION. The line sits at 3000. The guard's
            // reference is the LOWEST observed price ABOVE today's — 2800, not
            // 3000 — so a "was" of 3000 would mean the cart's own arithmetic had
            // been published as a discount claim. 28%, floored, never 33%.
            expect(dropped!.was_minor).toEqual(Number(ref[0].amount_minor))
            expect(dropped!.was_minor).toEqual(minor(PRICE_MID))
            expect(dropped!.was_minor).not.toEqual(minor(PRICE_START))
            expect(dropped!.now_minor).toEqual(minor(PRICE_END))
            expect(dropped!.discount_pct).toEqual(28)
            expect(dropped!.discount_pct).toEqual(
              Math.floor(
                ((minor(PRICE_MID) - minor(PRICE_END)) * 100) / minor(PRICE_MID)
              )
            )

            // And the stock nudge beside it still tells the truth about the one
            // unit a real order left behind.
            const low = nudges.find((n) => n.kind === "low_stock")
            expect(low).toBeTruthy()
            expect(low!.remaining).toEqual(await stockOf(sellerA.offerId))
        }


        // ═════════════════════════════════════════════════════════
        // 10 · nothing fabricated crossed the wire
        // ═════════════════════════════════════════════════════════
        // ── every scarcity number in every response is null or a number the database holds
        {
            const scarcityBodies = captured
              .filter((c) => c.step === "scarcity")
              .map((c) => c.body as { badges: Badge[] })

            expect(scarcityBodies.length).toBeGreaterThanOrEqual(3)

            for (const body of scarcityBodies) {
              for (const badge of body.badges) {
                for (const field of ["low_stock", "sold_24h", "carts_now"] as const) {
                  const value = badge[field]
                  if (value === null) {
                    continue
                  }
                  // A published number is an integer and is never 0: every
                  // threshold in this module forces at least 1, so a 0 on the
                  // wire would mean an unknown had become a number.
                  expect(Number.isSafeInteger(value)).toBe(true)
                  expect(value).toBeGreaterThan(0)
                }
                // Unknown stock stays unknown on every single read, in every
                // response, forever.
                if (badge.offer_id === sellerC.offerId) {
                  expect(badge.low_stock).toBeNull()
                }
              }
            }
        }

        // ── no response carries a discount percentage without the two recorded prices behind it
        {
            const walk = (value: unknown): void => {
              if (Array.isArray(value)) {
                value.forEach(walk)
                return
              }
              if (value === null || typeof value !== "object") {
                return
              }
              const node = value as Record<string, unknown>
              if ("discount_pct" in node) {
                const pct = node.discount_pct as number
                const was = node.was_minor as number
                const now = node.now_minor as number
                // A percentage may only exist alongside the pair it was derived
                // from, and must be that pair's floored quotient. Nothing else is
                // a claim uBid can back.
                expect(Number.isSafeInteger(was)).toBe(true)
                expect(Number.isSafeInteger(now)).toBe(true)
                expect(was).toBeGreaterThan(now)
                expect(pct).toEqual(Math.floor(((was - now) * 100) / was))
                expect(pct).toBeGreaterThan(0)
              }
              Object.values(node).forEach(walk)
            }

            expect(captured.length).toBeGreaterThan(0)
            for (const entry of captured) {
              walk(entry.body)
            }
        }

        // ── the ONLY notification rows written by this journey are the two confirmations
        {
            const { rows } = await knex.raw(
              `SELECT channel, template, count(*)::int AS n
                 FROM notification
                WHERE deleted_at IS NULL AND resource_type = 'order'
                  AND resource_id = ANY(:ids)
                GROUP BY channel, template ORDER BY template`,
              { ids: orderIds }
            )
            // No padded fan-out, no "also sent to" rows, no per-seller duplicate:
            // one channel, one template, exactly one row per order.
            expect(rows).toEqual([
              {
                channel: "email",
                template: "ubid-order-confirmation",
                n: 2,
              },
            ])

            // And nothing was written against an order this journey never placed.
            const { rows: strays } = await knex.raw(
              `SELECT count(*)::int AS n FROM notification
                WHERE deleted_at IS NULL AND template = 'ubid-order-confirmation'
                  AND NOT (resource_id = ANY(:ids))`,
              { ids: orderIds }
            )
            expect(Number(strays[0].n)).toEqual(0)
        }

      })
    })
  },
})
