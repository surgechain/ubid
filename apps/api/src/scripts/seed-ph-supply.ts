/**
 * F-32 · Provision genuine Philippine supply BESIDE the European demo data.
 *
 *   medusa exec ./src/scripts/seed-ph-supply.ts            # plan only, no writes
 *   medusa exec ./src/scripts/seed-ph-supply.ts -- --apply # writes
 *
 * What this script does NOT do, by construction:
 *
 *   * It never updates, re-prices or deletes an existing seller, product,
 *     price or offer. Every write is an INSERT of a new object. `ubid_price_history`
 *     is an append-only trigger on `price`, so a bulk re-pricing of the 1,112
 *     cloned peso prices would permanently write thousands of fabricated
 *     UPDATED rows — manufacturing the fake "was" price the recorder exists to
 *     prevent. Suspending the European seed sellers is a separate, reversible
 *     script: `suspend-eu-seed-sellers.ts`.
 *
 *   * It never converts a currency. The peso figures are authored in
 *     `ph-supply/catalog.ts` as seller-set prices and reach a price row only
 *     through `sellerSetPhp`, which refuses any other basis. There is no rate,
 *     no multiplier and no foreign amount anywhere in `ph-supply/`.
 *
 *   * It never creates a department. ADR-003 freezes the canonical tree; a
 *     missing department handle is refused, not invented.
 *
 * It refuses before writing if any invariant in `ph-supply/invariants.ts`
 * fails, and audits the database afterwards with the same rules expressed as
 * SQL.
 */

import type { ExecArgs } from "@medusajs/framework/types"
import crypto from "node:crypto"

import {
  ContainerRegistrationKeys,
  Modules,
} from "@medusajs/framework/utils"
import { ProductStatus, type CreateOfferDTO } from "@mercurjs/types"
import {
  approveSellerWorkflow,
  createOffersWorkflow,
  createProductsWorkflow,
  createSellerAccountWorkflow,
  createSellerShippingOptionsWorkflow,
  createSellerStockLocationsWorkflow,
} from "@mercurjs/core/workflows"
import {
  createLocationFulfillmentSetWorkflow,
  createServiceZonesWorkflow,
  createShippingProfilesWorkflow,
  linkSalesChannelsToStockLocationWorkflow,
} from "@medusajs/medusa/core-flows"

import { buildPlan, type ProvisioningPlan } from "./ph-supply/plan"
import {
  auditDatabase,
  checkPlan,
  formatViolations,
  type SqlRunner,
} from "./ph-supply/invariants"
import {
  assertFixtureTablesPresent,
  recordFixtureObjects,
  registrationsForPlan,
  writeMeasurements,
  writePickupAddress,
} from "./ph-supply/sql"
import { PH_FIXTURE_MARKER } from "./ph-supply/marker"
import { PH_EMPTY_DEPARTMENT_HANDLES } from "./ph-supply/catalog"

const SHARED_SHIPPING_PROFILE = "Marketplace Shipping"
/**
 * 🔒 Generated per run, never committed and never logged.
 *
 * A fixed password in the repository would create eight APPROVED vendor
 * logins whose credential is known to anyone with read access — and an
 * approved seller can write catalogue and inventory. The accounts exist so
 * the fixture is reachable through the real vendor surface; nobody needs to
 * log into them, so nobody needs to know the password.
 */
const FIXTURE_PASSWORD = `fx-${crypto.randomBytes(24).toString("base64url")}`
const STOCKED_QUANTITY = 500

const summarise = (plan: ProvisioningPlan) => {
  const departments = new Set(plan.products.map((p) => p.department_handle))
  const variants = plan.products.reduce((n, p) => n + p.variants.length, 0)
  return [
    `marker            ${plan.marker}`,
    `batch             ${plan.batch_ref}`,
    `sellers           ${plan.sellers.length} (all currency_code = php)`,
    `pickup addresses  ${plan.sellers.length} (four-level PH hierarchy)`,
    `products          ${plan.products.length} across ${departments.size} departments`,
    `variants          ${variants}`,
    `measurements      ${plan.measurements.length} keyed (seller_id, variant_id)`,
    `offers            ${plan.offers.length}, php only, seller-set`,
  ].join("\n  ")
}

export default async function seedPhSupply({ container, args }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const link = container.resolve(ContainerRegistrationKeys.LINK)
  const knex = container.resolve(
    ContainerRegistrationKeys.PG_CONNECTION
  ) as SqlRunner

  const apply = args.includes("--apply")

  // 🔒 Two independent gates before anything is written, following the rule
  // F-34 established for carriers: registration is not enablement, and only
  // the exact string "true" opts in. Fixture sellers are approved accounts, so
  // creating them anywhere real is a security event, not a convenience.
  if (apply) {
    if (process.env.UBID_ALLOW_FIXTURES !== "true") {
      throw new Error(
        "refusing to write fixture supply: set UBID_ALLOW_FIXTURES=true to confirm this is a development database"
      )
    }
    if ((process.env.NODE_ENV ?? "").toLowerCase() === "production") {
      throw new Error(
        "refusing to write fixture supply: NODE_ENV is production. Fixture sellers are approved accounts."
      )
    }
  }
  const plan = buildPlan(new Date().toISOString().slice(0, 10))

  await assertFixtureTablesPresent(knex)

  const { rows: foreignRows } = await knex.raw(
    `SELECT DISTINCT amount FROM price
      WHERE currency_code IN ('usd','eur') AND deleted_at IS NULL AND amount > 0`
  )
  const foreignAmounts = foreignRows.map((row) => Number(row.amount))

  const violations = checkPlan(plan, foreignAmounts)

  logger.info(`F-32 PH supply plan\n  ${summarise(plan)}`)
  logger.info(
    `Checked the plan's peso prices against ${foreignAmounts.length} distinct live usd/eur amounts.`
  )

  if (violations.length > 0) {
    logger.error(
      `Plan refused — ${violations.length} invariant violations:\n${formatViolations(violations)}`
    )
    throw new Error("PH supply plan is invalid; nothing was written")
  }
  logger.info("Plan satisfies every F-32 invariant.")

  if (!apply) {
    logger.info(
      "Dry run. Re-run with `-- --apply` to write. No row was created, updated or deleted."
    )
    return
  }

  const { data: existing } = await query.graph({
    entity: "seller",
    fields: ["id", "external_id"],
    filters: { external_id: plan.sellers.map((s) => s.external_id) },
  })
  if (existing.length > 0) {
    logger.info(
      `${existing.length} PH fixture sellers already exist; nothing to do. Remove them by their ubid_fixture_object rows first if you want a clean batch.`
    )
    return
  }

  const { data: phRegions } = await query.graph({
    entity: "region",
    fields: ["id", "name", "currency_code"],
    filters: { currency_code: "php" },
  })
  const phRegion = phRegions[0]
  if (!phRegion) {
    throw new Error(
      "no region with currency_code = php exists; PH supply cannot be priced into a region that is not configured"
    )
  }

  const { data: salesChannels } = await query.graph({
    entity: "sales_channel",
    fields: ["id"],
    filters: { name: "Default Sales Channel" },
  })
  const salesChannelId = salesChannels[0]?.id as string | undefined
  if (!salesChannelId) {
    throw new Error("the default sales channel is missing; PH stock locations cannot be linked")
  }

  const { data: departments } = await query.graph({
    entity: "product_category",
    fields: ["id", "handle"],
    filters: { handle: PH_EMPTY_DEPARTMENT_HANDLES },
  })
  const departmentIdByHandle = new Map<string, string>(
    departments.map((row) => [row.handle as string, row.id as string])
  )
  const missingDepartments = PH_EMPTY_DEPARTMENT_HANDLES.filter(
    (handle) => !departmentIdByHandle.has(handle)
  )
  if (missingDepartments.length > 0) {
    throw new Error(
      `missing canonical departments: ${missingDepartments.join(", ")} — ADR-003 freezes the department tree, so this script refuses to create one. Apply ops/acceptance/apply-department-taxonomy.py first.`
    )
  }

  let shippingProfileId: string
  const { data: profiles } = await query.graph({
    entity: "shipping_profile",
    fields: ["id"],
    filters: { name: SHARED_SHIPPING_PROFILE },
  })
  if (profiles[0]) {
    shippingProfileId = profiles[0].id as string
  } else {
    const {
      result: [created],
    } = await createShippingProfilesWorkflow(container).run({
      input: { data: [{ name: SHARED_SHIPPING_PROFILE, type: "default" }] },
    })
    shippingProfileId = created.id
  }

  const authModuleService = container.resolve(Modules.AUTH)

  const sellerIdBySlug = new Map<string, string>()
  const memberIdBySlug = new Map<string, string>()
  const stockLocationIdBySlug = new Map<string, string>()
  const pickupAddressIdBySlug = new Map<string, string>()

  for (const seller of plan.sellers) {
    logger.info(`Creating PH fixture seller "${seller.name}"...`)

    const registered = await authModuleService.register("emailpass", {
      body: { email: seller.email, password: FIXTURE_PASSWORD },
    })
    let authIdentityId = registered.authIdentity?.id
    if (!authIdentityId) {
      const [identity] = await authModuleService.listAuthIdentities({
        provider_identities: { entity_id: seller.email },
      })
      authIdentityId = identity?.id
    }
    if (!authIdentityId) {
      throw new Error(`no auth identity for ${seller.email}`)
    }

    const { result: created } = await createSellerAccountWorkflow(container).run({
      input: {
        auth_identity_id: authIdentityId,
        member_email: seller.member.email,
        first_name: seller.member.first_name,
        last_name: seller.member.last_name,
        seller: {
          name: seller.name,
          email: seller.email,
          currency_code: seller.currency_code,
          description: seller.description,
          external_id: seller.external_id,
          metadata: { ...seller.metadata },
        },
        address: { ...seller.seller_address, metadata: { ...seller.metadata } },
      },
    })
    const sellerId = created.id as string
    sellerIdBySlug.set(seller.slug, sellerId)

    await approveSellerWorkflow(container).run({
      input: { seller_id: sellerId },
    })

    const { data: members } = await query.graph({
      entity: "member",
      fields: ["id"],
      filters: { email: seller.member.email },
    })
    const memberId = members[0]?.id as string | undefined
    if (!memberId) {
      throw new Error(`no member created for ${seller.member.email}`)
    }
    memberIdBySlug.set(seller.slug, memberId)

    const { result: locations } = await createSellerStockLocationsWorkflow(
      container
    ).run({
      input: {
        seller_id: sellerId,
        locations: [
          {
            name: seller.stock_location.name,
            address: {
              address_1: seller.stock_location.address_1,
              city: seller.stock_location.city,
              province: seller.stock_location.province,
              postal_code: seller.stock_location.postal_code,
              country_code: seller.stock_location.country_code,
            },
          },
        ],
      },
    })
    const stockLocationId = locations[0].id as string
    stockLocationIdBySlug.set(seller.slug, stockLocationId)

    await link.create({
      [Modules.STOCK_LOCATION]: { stock_location_id: stockLocationId },
      [Modules.FULFILLMENT]: { fulfillment_provider_id: "manual_manual" },
    })

    await linkSalesChannelsToStockLocationWorkflow(container).run({
      input: { id: stockLocationId, add: [salesChannelId] },
    })

    await createLocationFulfillmentSetWorkflow(container).run({
      input: {
        location_id: stockLocationId,
        fulfillment_set_data: {
          name: `${seller.name} PH delivery`,
          type: "shipping",
        },
      },
    })

    const {
      data: [locationWithSet],
    } = await query.graph({
      entity: "stock_location",
      fields: ["id", "fulfillment_sets.id"],
      filters: { id: stockLocationId },
    })
    const fulfillmentSetId = locationWithSet?.fulfillment_sets?.[0]?.id as
      | string
      | undefined
    if (!fulfillmentSetId) {
      throw new Error(`no fulfillment set created for "${seller.name}"`)
    }

    const { result: serviceZones } = await createServiceZonesWorkflow(
      container
    ).run({
      input: {
        data: [
          {
            fulfillment_set_id: fulfillmentSetId,
            name: `${seller.name} Philippines`,
            geo_zones: [{ country_code: "ph", type: "country" as const }],
          },
        ],
      },
    })

    await createSellerShippingOptionsWorkflow(container).run({
      input: {
        seller_id: sellerId,
        shipping_options: [
          {
            name: "PH Standard Delivery",
            price_type: "flat",
            provider_id: "manual_manual",
            service_zone_id: serviceZones[0].id,
            shipping_profile_id: shippingProfileId,
            type: {
              label: "Standard",
              description: "Domestic PH delivery, 2-5 days outside Metro Manila.",
              code: "ph-standard",
            },
            prices: [
              { currency_code: "php", amount: 120 },
              { region_id: phRegion.id as string, amount: 120 },
            ],
            rules: [
              { attribute: "enabled_in_store", value: "true", operator: "eq" },
              { attribute: "is_return", value: "false", operator: "eq" },
            ],
          },
        ],
      },
    })

    pickupAddressIdBySlug.set(
      seller.slug,
      await writePickupAddress(knex, sellerId, seller)
    )
  }

  logger.info(`Creating ${plan.products.length} PH fixture products...`)
  await createProductsWorkflow(container).run({
    input: {
      created_by: memberIdBySlug.get(plan.sellers[0].slug)!,
      products: plan.products.map((product) => ({
        title: product.title,
        handle: product.handle,
        description: product.description,
        status: ProductStatus.PUBLISHED,
        category_ids: [departmentIdByHandle.get(product.department_handle)!],
        metadata: { ...product.metadata },
        variants: product.variants.map((variant) => ({
          title: variant.title,
          sku: variant.sku,
          metadata: { ...product.metadata },
        })),
      })),
    },
  })

  const { data: createdProducts } = await query.graph({
    entity: "product",
    fields: ["id", "handle", "variants.id", "variants.sku"],
    filters: { handle: plan.products.map((p) => p.handle) },
  })

  const productIdByHandle = new Map<string, string>()
  const variantIdBySku = new Map<string, string>()
  for (const product of createdProducts) {
    productIdByHandle.set(product.handle as string, product.id as string)
    for (const variant of (product.variants ?? []) as Array<{
      id: string
      sku: string | null
    }>) {
      if (variant.sku) {
        variantIdBySku.set(variant.sku, variant.id)
      }
    }
  }

  const offers: CreateOfferDTO[] = plan.offers.map((offer) => {
    const sellerId = sellerIdBySlug.get(offer.seller_slug)!
    const variantId = variantIdBySku.get(offer.variant_sku)
    if (!variantId) {
      throw new Error(`variant SKU "${offer.variant_sku}" was not created`)
    }
    return {
      seller_id: sellerId,
      created_by: memberIdBySlug.get(offer.seller_slug)!,
      sku: offer.sku,
      variant_id: variantId,
      shipping_profile_id: shippingProfileId,
      metadata: { ubid_fixture: PH_FIXTURE_MARKER, ubid_fixture_batch: plan.batch_ref },
      inventory_items: [
        {
          sku: offer.sku,
          stock_levels: [
            {
              location_id: stockLocationIdBySlug.get(offer.seller_slug)!,
              stocked_quantity: STOCKED_QUANTITY,
            },
          ],
        },
      ],
      prices: offer.prices.map((price) => ({
        amount: price.amount,
        currency_code: price.currency_code,
      })),
    }
  })

  logger.info(`Creating ${offers.length} PH fixture offers, peso prices only...`)
  await createOffersWorkflow(container).run({ input: { offers } })

  const { data: createdOffers } = await query.graph({
    entity: "offer",
    fields: ["id", "sku"],
    filters: { sku: plan.offers.map((o) => o.sku) },
  })
  const offerIdBySku = new Map<string, string>(
    createdOffers.map((row) => [row.sku as string, row.id as string])
  )

  logger.info(`Recording ${plan.measurements.length} per-seller measurements...`)
  const measured = await writeMeasurements(
    knex,
    plan.measurements,
    sellerIdBySlug,
    variantIdBySku
  )
  const notShippable = measured.filter((m) => m.shippable_state !== "SHIPPABLE")
  if (notShippable.length > 0) {
    throw new Error(
      `${notShippable.length} measurements did not derive SHIPPABLE; the parcels are incomplete`
    )
  }

  const registrations = registrationsForPlan(plan, {
    sellerIdBySlug,
    memberIdBySlug,
    productIdByHandle,
    variantIdBySku,
    offerIdBySku,
    stockLocationIdBySlug,
    pickupAddressIdBySlug,
  })
  const recorded = await recordFixtureObjects(
    knex,
    plan.marker,
    plan.batch_ref,
    registrations
  )
  logger.info(`Recorded ${recorded} objects in ubid_fixture_object.`)

  const audit = await auditDatabase(knex, plan.marker)
  if (audit.length > 0) {
    logger.error(
      `Post-write audit found ${audit.length} violations:\n${formatViolations(audit)}`
    )
    throw new Error(
      "PH supply was written but does not satisfy its invariants; inspect ubid_fixture_object and fix before relying on it"
    )
  }

  logger.info(
    `PH supply provisioned and audited clean. Every object carries ${plan.marker}.`
  )
}
