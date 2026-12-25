/**
 * Demo storefront filler — SIMULATED DATA, never production supply.
 *
 * Source: DummyJSON (https://dummyjson.com), MIT. Images are downloaded to the
 * storefront's public/ so nothing depends on a third-party CDN at page load.
 *
 * 🔑 Peso prices here are AUTHORED, not converted. There is no FX rate and no
 * multiplier anywhere in this file — that is exactly what produced the 1,112
 * fabricated prices F-38 exists to stop. Each price is a synthetic peso amount
 * drawn from a per-category band and tagged `price_basis: "SYNTHETIC"`.
 *
 * 🔑 Every row carries `metadata.is_demo = true`. The F-30/F-31/F-38 checks
 * exclude it, so demo stock never reads as real work owed or real supply.
 *
 * Remove everything this creates:
 *   bun run ops/demo/purge.ts
 */

import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import fs from "fs"
import path from "path"
import crypto from "crypto"

import {
  approveSellerWorkflow,
  createOffersWorkflow,
  createProductsWorkflow,
  createSellerAccountWorkflow,
  createSellerStockLocationsWorkflow,
} from "@mercurjs/core/workflows"
import { ProductStatus, type CreateOfferDTO } from "@mercurjs/types"

export const DEMO_MARKER = "UBID-DEMO-STOREFRONT-SIMULATED"
const SELLER_HANDLE = "demo-store"
const HANDLE_PREFIX = "demo-"
const SKU_PREFIX = "DEMO-"
const STOCK = 25

/** The four groups the owner asked to see, mapped to DummyJSON categories. */
const GROUPS: Record<string, string[]> = {
  "home-goods": ["home-decoration", "kitchen-accessories", "groceries"],
  clothing: ["mens-shirts", "mens-shoes", "womens-dresses", "womens-shoes", "tops"],
  electronics: ["laptops", "smartphones", "tablets", "mobile-accessories"],
  decor: ["furniture", "home-decoration"],
}

/**
 * Group -> an existing uBid LEAF category. `fashion` is a parent and its page
 * lists nothing directly, so clothing points at a leaf instead.
 */
const CATEGORY_FOR: Record<string, string> = {
  "home-goods": "home-living",
  decor: "home-living",
  clothing: "womens-fashion",
  electronics: "electronics",
}

/** Synthetic peso bands. Authored retail ranges — NOT derived from any USD figure. */
const BANDS: Record<string, [number, number]> = {
  "home-goods": [149, 2499],
  clothing: [299, 3999],
  electronics: [899, 64999],
  decor: [399, 8999],
}

/** Deterministic, so a re-run produces the same catalogue rather than new noise. */
const syntheticPeso = (seed: string, group: string): number => {
  const [lo, hi] = BANDS[group]
  const h = crypto.createHash("sha256").update(seed).digest()
  const n = h.readUInt32BE(0) / 0xffffffff
  const peso = Math.round((lo + n * (hi - lo)) / 10) * 10 - 1   // ends in 9, like PH retail
  return Math.max(lo, peso) * 100                                // centavos
}

type Dummy = {
  id: number; title: string; description: string; category: string
  images: string[]; thumbnail: string
}

const PUBLIC_DIRS = [
  "/home/administrator/mercur/apps/storefront/public/demo",
  "/home/administrator/mercur/apps/storefront/.next/standalone/apps/storefront/public/demo",
]

const downloadImage = async (url: string, name: string): Promise<string | null> => {
  const rel = `/demo/${name}`
  const target = path.join(PUBLIC_DIRS[0], name)
  if (!fs.existsSync(target)) {
    const res = await fetch(url)
    if (!res.ok) return null
    const buf = Buffer.from(await res.arrayBuffer())
    for (const d of PUBLIC_DIRS) {
      fs.mkdirSync(d, { recursive: true })
      fs.writeFileSync(path.join(d, name), buf)
    }
  } else if (!fs.existsSync(path.join(PUBLIC_DIRS[1], name))) {
    fs.mkdirSync(PUBLIC_DIRS[1], { recursive: true })
    fs.copyFileSync(target, path.join(PUBLIC_DIRS[1], name))
  }
  return rel
}

export default async function seedDemoStorefront({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)

  if (process.env.UBID_ALLOW_DEMO !== "true") {
    throw new Error("refusing: set UBID_ALLOW_DEMO=true to run the demo filler")
  }
  // NODE_ENV is an unreliable guard here: this build sets NODE_ENV=production
  // while pointing at the development database. So the guard is the database
  // NAME instead — the caller must state which database they are filling, and
  // it must match the one actually connected. You cannot fill a database you
  // did not name.
  const dbName = new URL(process.env.DATABASE_URL ?? "postgres://x/none").pathname.replace(/^\//, "")
  if (process.env.UBID_DEMO_DB !== dbName) {
    throw new Error(
      `refusing: set UBID_DEMO_DB to the database you mean to fill. ` +
        `Connected database is "${dbName}"; UBID_DEMO_DB is "${process.env.UBID_DEMO_DB ?? "<unset>"}".`
    )
  }

  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const link = container.resolve(ContainerRegistrationKeys.LINK)
  const sales = container.resolve(Modules.SALES_CHANNEL)
  const fulfillment = container.resolve(Modules.FULFILLMENT)

  // ---- source data -------------------------------------------------------
  const wanted = new Set(Object.values(GROUPS).flat())
  const res = await fetch("https://dummyjson.com/products?limit=0&select=title,description,category,images,thumbnail")
  const all: Dummy[] = (await res.json()).products
  const picked = all.filter((p) => wanted.has(p.category))
  const groupOf = (c: string): string =>
    Object.keys(GROUPS).find((g) => GROUPS[g].includes(c)) ?? "home-goods"

  logger.info(`DummyJSON: ${all.length} products, ${picked.length} in the four groups`)

  // ---- images ------------------------------------------------------------
  let imageCount = 0
  const thumbByItem = new Map<number, string>()
  for (const p of picked) {
    const src = p.thumbnail || p.images?.[0]
    if (!src) continue
    const name = `${HANDLE_PREFIX}${p.id}${path.extname(new URL(src).pathname) || ".png"}`
    const rel = await downloadImage(src, name)
    if (rel) { thumbByItem.set(p.id, rel); imageCount++ }
  }
  logger.info(`images available locally: ${imageCount}`)

  // ---- the one seller ----------------------------------------------------
  const demoMeta = { is_demo: true, ubid_demo: DEMO_MARKER, price_basis: "SYNTHETIC" }
  const { data: existing } = await query.graph({
    entity: "seller", fields: ["id", "handle"], filters: { handle: SELLER_HANDLE },
  })

  let sellerId: string
  let memberId: string
  if (existing.length) {
    sellerId = existing[0].id as string
    // Member has no seller_id property; it is reached by its own email.
    const { data: mem } = await query.graph({
      entity: "member", fields: ["id"],
      filters: { email: `owner@${SELLER_HANDLE}.ubid.test` },
    })
    if (!mem[0]?.id) throw new Error("Demo Store exists but its member does not")
    memberId = mem[0].id as string
    logger.info("Demo Store already exists; reusing it")
  } else {
    const auth = container.resolve(Modules.AUTH)
    const { authIdentity } = await auth.register("emailpass", {
      body: {
        email: `owner@${SELLER_HANDLE}.ubid.test`,
        password: crypto.randomBytes(24).toString("base64url"),
      },
    } as never) as { authIdentity: { id: string } }

    const memberEmail = `owner@${SELLER_HANDLE}.ubid.test`
    const { result: created } = await createSellerAccountWorkflow(container).run({
      input: {
        auth_identity_id: authIdentity.id,
        member_email: memberEmail,
        first_name: "Demo",
        last_name: "Store",
        seller: {
          name: "Demo Store",
          handle: SELLER_HANDLE,
          currency_code: "php",
          email: `store@${SELLER_HANDLE}.ubid.test`,
          description: "SIMULATED demo catalogue. Not a real seller.",
          metadata: { ...demoMeta },
          address: {
            address_1: "SIMULATED", city: "Manila",
            country_code: "ph", postal_code: "1000",
            metadata: { ...demoMeta },
          },
        },
      },
    })
    sellerId = (created as { id: string }).id
    await approveSellerWorkflow(container).run({ input: { seller_id: sellerId } })

    const { data: members } = await query.graph({
      entity: "member", fields: ["id"], filters: { email: memberEmail },
    })
    if (!members[0]?.id) throw new Error(`no member created for ${memberEmail}`)
    memberId = members[0].id as string
    logger.info(`created Demo Store ${sellerId}`)
  }

  // ---- stock location ----------------------------------------------------
  const { data: locs } = await query.graph({
    entity: "stock_location", fields: ["id", "name"], filters: { name: "Demo Store Warehouse" },
  })
  let locationId: string
  if (locs.length) locationId = locs[0].id as string
  else {
    const { result: madeLocs } = await createSellerStockLocationsWorkflow(container).run({
      input: {
        seller_id: sellerId,
        locations: [{ name: "Demo Store Warehouse", address: {
          address_1: "SIMULATED", city: "Manila", country_code: "ph", postal_code: "1000",
        } }],
      },
    })
    locationId = (madeLocs as Array<{ id: string }>)[0].id
  }
  const { data: cats } = await query.graph({
    entity: "product_category", fields: ["id", "handle"],
    filters: { handle: Object.values(CATEGORY_FOR) },
  })
  const categoryIdByHandle = new Map<string, string>(
    cats.map((c) => [c.handle as string, c.id as string])
  )

  const defaultChannel = (await sales.listSalesChannels({ name: "Default Sales Channel" }))[0]
  if (defaultChannel) {
    await link.create({
      [Modules.STOCK_LOCATION]: { stock_location_id: locationId },
      [Modules.SALES_CHANNEL]: { sales_channel_id: defaultChannel.id },
    }).catch(() => undefined)
  }
  const profiles = await fulfillment.listShippingProfiles({}, { take: 1 })
  const shippingProfileId = profiles[0].id

  // ---- products ----------------------------------------------------------
  const plan = picked.map((p) => {
    const group = groupOf(p.category)
    const handle = `${HANDLE_PREFIX}${p.id}`
    const sku = `${SKU_PREFIX}${p.id}`          // offer + inventory item
    const variantSku = `${SKU_PREFIX}V-${p.id}`  // must differ: one sku, one inventory item
    return {
      source: p, group, handle, sku, variantSku,
      amount: syntheticPeso(handle, group),
      thumbnail: thumbByItem.get(p.id) ?? null,
    }
  })

  const { data: already } = await query.graph({
    entity: "product", fields: ["id", "handle"],
    filters: { handle: plan.map((p) => p.handle) },
  })
  const have = new Set(already.map((p) => p.handle as string))
  const todo = plan.filter((p) => !have.has(p.handle))

  if (todo.length) {
    await createProductsWorkflow(container).run({
      input: {
        created_by: memberId,
        products: todo.map((p) => ({
          title: p.source.title,
          handle: p.handle,
          description: `${p.source.description}\n\n[SIMULATED DEMO ITEM — not real stock.]`,
          status: ProductStatus.PUBLISHED,
          thumbnail: p.thumbnail ?? undefined,
          images: p.thumbnail ? [{ url: p.thumbnail }] : undefined,
          sales_channels: defaultChannel ? [{ id: defaultChannel.id }] : undefined,
          category_ids: [categoryIdByHandle.get(CATEGORY_FOR[p.group])!].filter(Boolean),
          metadata: { ...demoMeta, demo_group: p.group, demo_source: "dummyjson" },
          variants: [{
            title: "Default",
            sku: p.variantSku,
            // Left unmanaged on purpose: the OFFER creates the inventory item,
            // and an auto-created variant item would collide on sku.
            manage_inventory: false,
            metadata: { ...demoMeta },
          }],
        })),
      },
    })
    logger.info(`created ${todo.length} demo products`)
  }

  const { data: created } = await query.graph({
    entity: "product", fields: ["id", "handle", "variants.id", "variants.sku"],
    filters: { handle: plan.map((p) => p.handle) },
  })
  const variantIdBySku = new Map<string, string>()
  for (const prod of created) {
    for (const v of (prod.variants ?? []) as Array<{ id: string; sku: string }>) {
      variantIdBySku.set(v.sku, v.id)
    }
  }

  // ---- offers, with synthetic peso prices ---------------------------------
  const { data: haveOffers } = await query.graph({
    entity: "offer", fields: ["id", "sku"], filters: { sku: plan.map((p) => p.sku) },
  })
  const offerHave = new Set(haveOffers.map((o) => o.sku as string))
  const offers: CreateOfferDTO[] = plan
    .filter((p) => !offerHave.has(p.sku) && variantIdBySku.has(p.variantSku))
    .map((p) => ({
      seller_id: sellerId,
      created_by: memberId,
      sku: p.sku,
      variant_id: variantIdBySku.get(p.variantSku)!,
      shipping_profile_id: shippingProfileId,
      metadata: { ...demoMeta },
      inventory_items: [{
        sku: p.sku,
        stock_levels: [{ location_id: locationId, stocked_quantity: STOCK }],
      }],
      prices: [{ amount: p.amount, currency_code: "php" }],
    }))

  if (offers.length) {
    await createOffersWorkflow(container).run({ input: { offers } })
    logger.info(`created ${offers.length} demo offers, peso prices only, SYNTHETIC`)
  }

  const byGroup: Record<string, number> = {}
  for (const p of plan) byGroup[p.group] = (byGroup[p.group] ?? 0) + 1
  logger.info(`DEMO READY — ${plan.length} products: ${JSON.stringify(byGroup)}`)
}
