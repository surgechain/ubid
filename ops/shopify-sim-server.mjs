/**
 * A Shopify Admin API test double.
 *
 * uBid cannot create Shopify Partner development stores without the owner's
 * Partner account, and a regression suite must not depend on a live merchant's
 * shop in any case. This speaks the parts of the API the connector actually
 * uses — the authorization code grant, the GraphQL Admin API, bulk operations
 * with their JSONL result, and HMAC-signed webhook delivery — so the connector
 * is exercised against the real protocol rather than against a mock of itself.
 *
 * What it proves: our OAuth, signature checking, bulk handling, normalisation,
 * idempotency, override and deletion behaviour.
 * What it cannot prove: that Shopify behaves as documented. Two live
 * development stores are still required before the connector goes near a real
 * merchant, and ADR-004 records that.
 */
import http from "node:http"
import crypto from "node:crypto"

const PORT = Number(process.env.SIM_PORT || 9911)
const SECRET = process.env.SHOPIFY_API_SECRET || ""
const API_VERSION = "2026-07"

/** shop domain -> state */
const shops = new Map()

const newShop = (domain, currency = "PHP", name = domain) => {
  const s = {
    domain, currency, name,
    token: "shpat_" + crypto.randomBytes(16).toString("hex"),
    revoked: false,
    installed: true,
    products: new Map(),   // gid -> product
    webhooks: new Set(),
    callback: null,
    bulk: null,
    bulkResults: new Map(),
    deliveries: [],
  }
  shops.set(domain, s)
  return s
}

const gid = (type, id) => `gid://shopify/${type}/${id}`

const send = (res, code, body, headers = {}) => {
  const b = typeof body === "string" ? body : JSON.stringify(body)
  res.writeHead(code, { "content-type": "application/json", ...headers })
  res.end(b)
}

const readBody = (req) => new Promise((resolve) => {
  const chunks = []
  req.on("data", (c) => chunks.push(c))
  req.on("end", () => resolve(Buffer.concat(chunks)))
})

// --- webhook delivery -------------------------------------------------------
let webhookSeq = 0
const deliver = async (shop, topic, payload, { badHmac = false, webhookId = null } = {}) => {
  if (!shop.callback) return { skipped: "no callback registered" }
  const raw = Buffer.from(JSON.stringify(payload))
  const hmac = badHmac
    ? crypto.createHmac("sha256", "not-the-app-secret").update(raw).digest("base64")
    : crypto.createHmac("sha256", SECRET).update(raw).digest("base64")
  const id = webhookId || `wh_${++webhookSeq}_${crypto.randomBytes(4).toString("hex")}`
  const res = await fetch(shop.callback, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-shopify-topic": topic,
      "x-shopify-shop-domain": shop.domain,
      "x-shopify-hmac-sha256": hmac,
      "x-shopify-webhook-id": id,
      "x-shopify-api-version": API_VERSION,
    },
    body: raw,
  })
  const out = { topic, id, status: res.status, body: await res.text().catch(() => "") }
  shop.deliveries.push(out)
  return out
}

// --- bulk JSONL -------------------------------------------------------------
const buildJsonl = (shop, filter) => {
  const lines = []
  for (const p of shop.products.values()) {
    if (p.deleted) continue
    if (filter?.updatedAfter && new Date(p.updatedAt) <= new Date(filter.updatedAfter)) continue
    lines.push(JSON.stringify({
      id: p.id, title: p.title, handle: p.handle, vendor: p.vendor,
      productType: p.productType, status: p.status, tags: p.tags,
      category: p.category ? { fullName: p.category } : null,
    }))
    for (const c of p.collections || []) {
      lines.push(JSON.stringify({ id: gid("Collection", c.id), title: c.title, __parentId: p.id }))
    }
    for (const v of p.variants) {
      lines.push(JSON.stringify({
        id: v.id, title: v.title, sku: v.sku, barcode: v.barcode,
        price: String(v.price), inventoryQuantity: v.inventoryQuantity,
        inventoryItem: { id: v.inventoryItemId },
        __parentId: p.id,
      }))
    }
  }
  return lines.join("\n") + (lines.length ? "\n" : "")
}

const productNode = (p) => ({
  id: p.id, title: p.title, handle: p.handle, vendor: p.vendor,
  productType: p.productType, status: p.status, tags: p.tags,
  category: p.category ? { fullName: p.category } : null,
  collections: { edges: (p.collections || []).map((c) => ({ node: { id: gid("Collection", c.id), title: c.title } })) },
  variants: {
    edges: p.variants.map((v) => ({
      node: {
        id: v.id, title: v.title, sku: v.sku, barcode: v.barcode,
        price: String(v.price), inventoryQuantity: v.inventoryQuantity,
        inventoryItem: { id: v.inventoryItemId },
      },
    })),
  },
})

// --- GraphQL ----------------------------------------------------------------
const graphql = (shop, { query, variables }) => {
  if (/bulkOperationRunQuery/.test(query)) {
    const inner = variables?.q || ""
    const m = inner.match(/updated_at:>'([^']+)'/)
    const id = gid("BulkOperation", Date.now())
    const jsonl = buildJsonl(shop, m ? { updatedAfter: m[1] } : null)
    shop.bulkResults.set(id, jsonl)
    shop.bulk = {
      id, status: "COMPLETED", errorCode: null,
      objectCount: String(jsonl.split("\n").filter(Boolean).length),
      url: `http://127.0.0.1:${PORT}/_bulk/${encodeURIComponent(id)}`,
    }
    return { data: { bulkOperationRunQuery: { bulkOperation: { id, status: "CREATED" }, userErrors: [] } } }
  }
  if (/currentBulkOperation/.test(query)) {
    return { data: { currentBulkOperation: shop.bulk } }
  }
  if (/webhookSubscriptionCreate/.test(query)) {
    const topic = variables?.topic
    const cb = variables?.sub?.callbackUrl
    if (cb) shop.callback = cb
    shop.webhooks.add(topic)
    return { data: { webhookSubscriptionCreate: { webhookSubscription: { id: gid("WebhookSubscription", topic) }, userErrors: [] } } }
  }
  if (/product\(id:/.test(query) || /\bproduct\s*\(/.test(query)) {
    const p = shop.products.get(variables?.id)
    return { data: { product: p && !p.deleted ? productNode(p) : null } }
  }
  if (/shop\s*{/.test(query)) {
    return { data: { shop: { name: shop.name, currencyCode: shop.currency, myshopifyDomain: shop.domain } } }
  }
  return { errors: [{ message: "unsupported query in the test double" }] }
}

// --- HTTP -------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`)
  const path = url.pathname
  const body = ["POST", "PUT", "PATCH"].includes(req.method) ? await readBody(req) : Buffer.alloc(0)
  const json = () => { try { return JSON.parse(body.toString() || "{}") } catch { return {} } }

  // ---- test control plane (not part of Shopify) ----
  if (path.startsWith("/_control/")) {
    const op = path.slice("/_control/".length)
    const b = json()
    if (op === "reset") { shops.clear(); return send(res, 200, { ok: true }) }
    if (op === "shop") {
      const s = newShop(b.domain, b.currency || "PHP", b.name || b.domain)
      return send(res, 200, { domain: s.domain, currency: s.currency })
    }
    const shop = shops.get(b.domain)
    if (!shop) return send(res, 404, { error: "unknown shop" })
    if (op === "product") {
      const pid = gid("Product", b.id)
      shop.products.set(pid, {
        id: pid, title: b.title, handle: b.handle || String(b.id),
        vendor: b.vendor || null, productType: b.productType || null,
        status: b.status || "ACTIVE", tags: b.tags || [],
        category: b.category || null,
        collections: b.collections || [],
        deleted: false, updatedAt: new Date().toISOString(),
        variants: (b.variants || []).map((v) => ({
          id: gid("ProductVariant", v.id), title: v.title || "Default Title",
          sku: v.sku ?? null, barcode: v.barcode ?? null,
          price: v.price, inventoryQuantity: v.inventoryQuantity ?? 0,
          inventoryItemId: gid("InventoryItem", v.inventoryItemId || v.id),
        })),
      })
      return send(res, 200, { id: pid })
    }
    if (op === "variant") {
      for (const p of shop.products.values()) {
        const v = p.variants.find((x) => x.id === gid("ProductVariant", b.variantId))
        if (v) {
          if (b.price !== undefined) v.price = b.price
          if (b.inventoryQuantity !== undefined) v.inventoryQuantity = b.inventoryQuantity
          if (b.sku !== undefined) v.sku = b.sku
          p.updatedAt = new Date().toISOString()
          return send(res, 200, { ok: true, product: p.id, variant: v.id })
        }
      }
      return send(res, 404, { error: "unknown variant" })
    }
    if (op === "remove-variant") {
      for (const p of shop.products.values()) {
        const i = p.variants.findIndex((x) => x.id === gid("ProductVariant", b.variantId))
        if (i >= 0) {
          p.variants.splice(i, 1)
          p.updatedAt = new Date().toISOString()
          return send(res, 200, { ok: true, product: p.id })
        }
      }
      return send(res, 404, { error: "unknown variant" })
    }
    if (op === "delete-product") {
      const p = shop.products.get(gid("Product", b.id))
      if (!p) return send(res, 404, { error: "unknown product" })
      p.deleted = true
      return send(res, 200, { ok: true, id: p.id })
    }
    if (op === "currency") { shop.currency = b.currency; return send(res, 200, { ok: true }) }
    if (op === "force-scope") { shop.forcedScope = b.scope; return send(res, 200, { ok: true }) }
    if (op === "revoke") { shop.revoked = true; return send(res, 200, { ok: true }) }
    if (op === "emit") {
      const out = await deliver(shop, b.topic, b.payload || {},
        { badHmac: !!b.badHmac, webhookId: b.webhookId || null })
      return send(res, 200, out)
    }
    if (op === "state") {
      return send(res, 200, {
        domain: shop.domain, currency: shop.currency, callback: shop.callback,
        webhooks: [...shop.webhooks], deliveries: shop.deliveries.slice(-20),
        products: [...shop.products.values()].map((p) => ({
          id: p.id, title: p.title, deleted: p.deleted,
          variants: p.variants.map((v) => ({ id: v.id, sku: v.sku, price: v.price, qty: v.inventoryQuantity })),
        })),
      })
    }
    return send(res, 404, { error: "unknown control op" })
  }

  if (path.startsWith("/_bulk/")) {
    const id = decodeURIComponent(path.slice("/_bulk/".length))
    for (const s of shops.values()) {
      if (s.bulkResults.has(id)) {
        res.writeHead(200, { "content-type": "application/jsonl" })
        return res.end(s.bulkResults.get(id))
      }
    }
    return send(res, 404, { error: "no such bulk result" })
  }

  // ---- shop-scoped Shopify surface ----
  const parts = path.split("/").filter(Boolean)
  const shop = shops.get(parts[0])
  if (!shop) return send(res, 404, { error: "unknown shop", path })
  const rest = "/" + parts.slice(1).join("/")

  if (rest === "/admin/oauth/authorize") {
    const redirect = url.searchParams.get("redirect_uri")
    const state = url.searchParams.get("state")
    const q = {
      code: "authcode_" + crypto.randomBytes(8).toString("hex"),
      shop: shop.domain,
      state,
      timestamp: String(Math.floor(Date.now() / 1000)),
    }
    const message = Object.keys(q).sort().map((k) => `${k}=${q[k]}`).join("&")
    q.hmac = crypto.createHmac("sha256", SECRET).update(message).digest("hex")
    shop.pendingCode = q.code
    // A merchant can decline part of what an app asks for; the token then comes
    // back narrower than requested and the connector must notice.
    shop.pendingScope = shop.forcedScope || url.searchParams.get("scope") || ""
    const target = `${redirect}?${new URLSearchParams(q).toString()}`
    res.writeHead(302, { location: target })
    return res.end()
  }

  if (rest === "/admin/oauth/access_token") {
    const b = json()
    if (!b.code || b.code !== shop.pendingCode) return send(res, 400, { error: "invalid_request" })
    shop.pendingCode = null
    shop.installed = true
    shop.revoked = false
    return send(res, 200, { access_token: shop.token, scope: shop.pendingScope || "" })
  }

  if (rest === `/admin/api/${API_VERSION}/graphql.json`) {
    const token = req.headers["x-shopify-access-token"]
    if (shop.revoked || !shop.installed) return send(res, 401, { errors: "[API] Invalid API key or access token" })
    if (token !== shop.token) return send(res, 401, { errors: "[API] Invalid API key or access token" })
    return send(res, 200, graphql(shop, json()))
  }

  return send(res, 404, { error: "not implemented in the test double", path: rest })
})

server.listen(PORT, "127.0.0.1", () => {
  console.log(`shopify test double listening on 127.0.0.1:${PORT} (api ${API_VERSION})`)
})
