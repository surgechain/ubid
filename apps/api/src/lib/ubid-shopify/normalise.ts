import crypto from "crypto"
import { isValidGtin } from "../ubid-import/csv"
import type { NormalisedItem } from "../ubid-import/types"

/**
 * Shopify → the uBid ImportItem contract.
 *
 * This is the whole of the Shopify-specific pipeline. Everything downstream —
 * category mapping, matching, review, commit, inventory — is the engine the CSV
 * Golden Slice proved, unchanged. If this file grows a second matcher or a
 * second commit path, the connector has stopped being an adapter.
 */

export interface ShopifyProductNode {
  id: string
  title: string
  handle?: string
  vendor?: string | null
  productType?: string | null
  status?: string
  tags?: string[]
  category?: { fullName?: string } | null
  collections?: string[]
}

export interface ShopifyVariantNode {
  id: string
  title?: string | null
  sku?: string | null
  barcode?: string | null
  price?: string | number | null
  inventoryQuantity?: number | null
  inventoryItem?: { id?: string } | null
}

export interface ShopifyRow {
  product: ShopifyProductNode
  variant: ShopifyVariantNode
}

/**
 * A bulk result is a flat JSONL stream: products first, then their children
 * carrying __parentId. Children are told apart by their GID type rather than by
 * shape, so a future field cannot make a collection look like a variant.
 */
export const gidType = (gid: unknown): string | null => {
  if (typeof gid !== "string") return null
  const m = gid.match(/^gid:\/\/shopify\/([A-Za-z]+)\//)
  return m ? m[1] : null
}

export const rowsFromJsonl = (lines: any[]): ShopifyRow[] => {
  const products = new Map<string, ShopifyProductNode>()
  const variants: Array<{ parent: string; node: ShopifyVariantNode }> = []

  for (const line of lines) {
    const type = gidType(line?.id)
    if (type === "Product") {
      products.set(line.id, {
        id: line.id, title: line.title, handle: line.handle,
        vendor: line.vendor ?? null, productType: line.productType ?? null,
        status: line.status, tags: line.tags ?? [],
        category: line.category ?? null, collections: [],
      })
    } else if (type === "ProductVariant") {
      variants.push({ parent: line.__parentId, node: line })
    } else if (type === "Collection" && line.__parentId) {
      const p = products.get(line.__parentId)
      if (p && line.title) p.collections!.push(line.title)
    }
  }

  const rows: ShopifyRow[] = []
  for (const v of variants) {
    const p = products.get(v.parent)
    if (p) rows.push({ product: p, variant: v.node })
  }
  return rows
}

/** The same shape from a live product query, whose connections are nested. */
export const rowsFromProduct = (product: any): ShopifyRow[] => {
  if (!product) return []
  const p: ShopifyProductNode = {
    id: product.id, title: product.title, handle: product.handle,
    vendor: product.vendor ?? null, productType: product.productType ?? null,
    status: product.status, tags: product.tags ?? [], category: product.category ?? null,
    collections: (product.collections?.edges ?? []).map((e: any) => e.node?.title).filter(Boolean),
  }
  return (product.variants?.edges ?? []).map((e: any) => ({ product: p, variant: e.node }))
}

/**
 * Where a Shopify product says it belongs. Order of trust: Shopify's own
 * standard taxonomy, then the merchant's product type, then a collection name,
 * then a tag. Whatever comes out is only ever an *input* to the uBid mapper,
 * which alone decides — and which can never create a department (ADR-003).
 */
export const sourceCategory = (p: ShopifyProductNode): string | null => {
  const std = p.category?.fullName?.trim()
  if (std) {
    // "Apparel & Accessories > Shoes" — the leaf is the specific claim.
    const leaf = std.split(">").pop()!.trim()
    if (leaf) return leaf
  }
  if (p.productType && p.productType.trim()) return p.productType.trim()
  if (p.collections?.length) return p.collections[0]
  if (p.tags?.length) return p.tags[0]
  return null
}

export const variantSku = (r: ShopifyRow): string => {
  const sku = (r.variant.sku || "").trim()
  if (sku) return sku
  // A merchant is not obliged to use SKUs, but a uBid offer is identified by
  // one. A derived SKU is stable across syncs because the variant id is.
  const numeric = String(r.variant.id).split("/").pop()
  return `SHOPIFY-${numeric}`
}

export interface NormalisedShopifyItem {
  normalised: NormalisedItem
  external_variant_id: string
  external_product_id: string
  external_inventory_item_id: string | null
  source_price: number | null
  source_currency: string
  /** 'ok' when the source already quotes PHP; 'required_php' otherwise. */
  price_state: "ok" | "required_php"
  category_external: string | null
}

/**
 * Ruling 8: uBid never invents a foreign-exchange rate. A shop that does not
 * quote PHP produces a fully staged item with **no price**, flagged so the
 * seller must supply one. The source figure is kept beside it as context, never
 * as a number anything downstream can spend.
 */
export const normaliseRow = (r: ShopifyRow, shopCurrency: string): NormalisedShopifyItem => {
  const cur = (shopCurrency || "").toLowerCase()
  const rawPrice = r.variant.price === null || r.variant.price === undefined
    ? null : Number(r.variant.price)
  const price = Number.isFinite(rawPrice as number) ? (rawPrice as number) : null
  const isPhp = cur === "php"
  const barcode = (r.variant.barcode || "").trim() || null

  const productTitle = (r.product.title || "").trim()
  const variantTitle = (r.variant.title || "").trim()

  return {
    normalised: {
      external_id: r.variant.id,
      sku: variantSku(r),
      gtin: isValidGtin(barcode) ? barcode!.replace(/\D/g, "") : null,
      brand: (r.product.vendor || "").trim() || null,
      title: productTitle || variantSku(r),
      // Shopify names a single-variant product's variant "Default Title";
      // carrying that through would create a uBid variant called that.
      variant_title: variantTitle && variantTitle !== "Default Title" ? variantTitle : null,
      price: isPhp ? price : null,
      currency_code: "php",
      quantity: typeof r.variant.inventoryQuantity === "number"
        ? Math.max(0, r.variant.inventoryQuantity) : null,
      category: sourceCategory(r.product),
    },
    external_variant_id: r.variant.id,
    external_product_id: r.product.id,
    external_inventory_item_id: r.variant.inventoryItem?.id ?? null,
    source_price: price,
    source_currency: cur || "unknown",
    price_state: isPhp ? "ok" : "required_php",
    category_external: sourceCategory(r.product),
  }
}

/**
 * Change detection. Deliberately narrow: it covers what uBid actually mirrors,
 * so a merchant editing their SEO description does not re-open a review queue.
 */
export const sourceHash = (n: NormalisedShopifyItem): string =>
  crypto.createHash("sha256").update(JSON.stringify({
    v: n.external_variant_id,
    sku: n.normalised.sku,
    gtin: n.normalised.gtin,
    title: n.normalised.title,
    variant_title: n.normalised.variant_title,
    price: n.source_price,
    currency: n.source_currency,
    qty: n.normalised.quantity,
    category: n.category_external,
  })).digest("hex")

/**
 * Validation for a connector row. It differs from the CSV validator in exactly
 * one respect, and on purpose: a missing PHP price is a *staged* state that the
 * seller resolves in review, not an invalid row they must fix at source. A
 * merchant cannot re-price their whole Shopify catalogue in pesos to sell here.
 */
export const validateShopify = (n: NormalisedShopifyItem): string[] => {
  const errs: string[] = []
  const i = n.normalised
  if (!i.sku) errs.push("no sku could be derived")
  if (!i.title) errs.push("missing title")
  if (n.price_state === "ok") {
    if (i.price === null) errs.push("missing price")
    else if (i.price <= 0) errs.push("price must be greater than zero")
  }
  if (i.quantity !== null && i.quantity < 0) errs.push("quantity cannot be negative")
  return errs
}
