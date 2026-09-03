import { graphqlUrl, SHOPIFY_API_VERSION } from "./config"

/**
 * Shopify Admin API client — GraphQL only.
 *
 * The REST Admin API is legacy and new public apps must be built exclusively on
 * GraphQL (ADR-004, verified). There is deliberately no REST path here at all,
 * so a later contributor cannot reach for one by accident.
 */

export class ShopifyAuthError extends Error {}
export class ShopifyApiError extends Error {
  constructor(message: string, readonly detail?: unknown) { super(message) }
}

export interface ShopifyCreds { shop: string; token: string }

export const graphql = async <T = any>(
  { shop, token }: ShopifyCreds,
  query: string,
  variables: Record<string, unknown> = {}
): Promise<T> => {
  const res = await fetch(graphqlUrl(shop), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-shopify-access-token": token,
      accept: "application/json",
    },
    body: JSON.stringify({ query, variables }),
  })

  // 401/403 mean the merchant revoked us or the token expired. That is the
  // seller's problem to fix, so it is a distinct class from "Shopify is down".
  if (res.status === 401 || res.status === 403) {
    throw new ShopifyAuthError(`Shopify rejected the credential (${res.status})`)
  }
  if (!res.ok) {
    throw new ShopifyApiError(`Shopify returned ${res.status}`, await res.text().catch(() => ""))
  }
  const body: any = await res.json()
  if (body?.errors?.length) {
    const first = body.errors[0]
    // Shopify reports an invalid token as a GraphQL error with a 200 as well.
    if (String(first?.extensions?.code || "").toUpperCase() === "UNAUTHENTICATED") {
      throw new ShopifyAuthError(first?.message || "unauthenticated")
    }
    throw new ShopifyApiError(first?.message || "GraphQL error", body.errors)
  }
  return body.data as T
}

export const shopInfo = async (creds: ShopifyCreds) => {
  const d = await graphql<any>(creds, `{ shop { name currencyCode myshopifyDomain } }`)
  return d.shop as { name: string; currencyCode: string; myshopifyDomain: string }
}

/** Fields a product and its variants must carry for uBid to normalise them. */
export const PRODUCT_FIELDS = `
  id
  title
  handle
  vendor
  productType
  status
  tags
  category { fullName }
`

export const VARIANT_FIELDS = `
  id
  title
  sku
  barcode
  price
  inventoryQuantity
  inventoryItem { id }
`

export const BULK_PRODUCTS_QUERY = (filter: string) => `
{
  products${filter} {
    edges { node {
      ${PRODUCT_FIELDS}
      collections { edges { node { id title } } }
      variants { edges { node { ${VARIANT_FIELDS} } } }
    } }
  }
}`

export const startBulkQuery = async (creds: ShopifyCreds, query: string) => {
  const d = await graphql<any>(
    creds,
    `mutation ($q: String!) {
       bulkOperationRunQuery(query: $q) {
         bulkOperation { id status }
         userErrors { field message }
       }
     }`,
    { q: query }
  )
  const r = d.bulkOperationRunQuery
  if (r?.userErrors?.length) {
    throw new ShopifyApiError(r.userErrors[0].message, r.userErrors)
  }
  return r.bulkOperation as { id: string; status: string }
}

export const currentBulk = async (creds: ShopifyCreds) => {
  const d = await graphql<any>(
    creds,
    `{ currentBulkOperation(type: QUERY) { id status errorCode objectCount url } }`
  )
  return d.currentBulkOperation as
    | { id: string; status: string; errorCode: string | null; objectCount: string; url: string | null }
    | null
}

/**
 * Wait for a bulk query. The `bulk_operations/finish` webhook is the production
 * signal; polling is the fallback that keeps an import honest when a webhook is
 * missed, which the reconciliation design assumes will happen.
 */
export const awaitBulk = async (
  creds: ShopifyCreds,
  { timeoutMs = 180_000, intervalMs = 1_000 } = {}
) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const op = await currentBulk(creds)
    if (op && ["COMPLETED", "FAILED", "CANCELED", "EXPIRED"].includes(op.status)) return op
    if (Date.now() > deadline) throw new ShopifyApiError("bulk query did not finish in time")
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

/** A bulk result is JSONL: one object per line, children carrying __parentId. */
export const fetchJsonl = async (url: string): Promise<any[]> => {
  const res = await fetch(url)
  if (!res.ok) throw new ShopifyApiError(`bulk result fetch returned ${res.status}`)
  const text = await res.text()
  return text.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l))
}

/** Targeted re-fetch for a webhook. Never trust the webhook payload as truth. */
export const fetchProduct = async (creds: ShopifyCreds, gid: string) =>
  (await graphql<any>(
    creds,
    `query ($id: ID!) {
       product(id: $id) {
         ${PRODUCT_FIELDS}
         collections(first: 20) { edges { node { id title } } }
         variants(first: 250) { edges { node { ${VARIANT_FIELDS} } } }
       }
     }`,
    { id: gid }
  )).product

export const apiVersion = SHOPIFY_API_VERSION
