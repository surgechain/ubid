import fs from "fs"
import path from "path"

/**
 * F-39 · The guard that makes a future middleware exemption LOUD.
 *
 * Every uBid vendor route resolves the store it is acting as through
 * `requireSellerId` (apps/api/src/lib/ubid-import/seller.ts), which reads
 * `req.seller_context` and nothing else. That context exists only because core
 * registers `ensureSellerMiddleware` on the `/vendor/*` matcher and validates
 * the caller against `seller_member` before any handler runs.
 *
 * That is a load-bearing assumption held in a file this app does not own, so it
 * is asserted here rather than believed. The suite fails — naming the route —
 * if any of the following becomes true:
 *
 *   - a uBid vendor route stops being matched by the catch-all that carries
 *     `ensureSellerMiddleware` (the matcher is narrowed, or a route is mounted
 *     outside it);
 *   - a uBid vendor route lands inside core's `sellerlessRoutes` exemption list
 *     (added by hand, or earned by declaring `AUTHENTICATE = false`, which
 *     `scanUnauthenticatedRoutes` turns into an exemption automatically);
 *   - a route resolves its seller any other way — a raw `x-seller-id` read, or
 *     `req.seller_context` inlined without the refusal;
 *   - the resolver regains a header fallback.
 *
 * A route outside the matcher is not a style problem: it is the live version of
 * the bug this file exists for, because an unauthenticated request header would
 * then *be* the seller identity.
 */

const repoRoot = (() => {
  let dir = __dirname
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(dir, "packages", "core", "package.json"))) return dir
    dir = path.dirname(dir)
  }
  throw new Error("could not locate the repository root from " + __dirname)
})()

const apiAppRoot = path.join(repoRoot, "apps", "api")
const vendorApiDir = path.join(apiAppRoot, "src", "api", "vendor")
const coreVendorMiddlewares = path.join(
  repoRoot, "packages", "core", "src", "api", "vendor", "middlewares.ts"
)
const resolverFile = path.join(apiAppRoot, "src", "lib", "ubid-import", "seller.ts")

/** Every `route.ts` under the uBid vendor tree, as repo-relative paths. */
const routeFiles = (() => {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === "__tests__") continue
        walk(full)
      } else if (/^route\.(ts|tsx|js|jsx)$/.test(entry.name)) {
        out.push(full)
      }
    }
  }
  walk(vendorApiDir)
  return out.sort()
})()

/** `/vendor/imports/[id]/items/route.ts` -> `/vendor/imports/[id]/items`. */
const routePath = (file: string): string =>
  "/" +
  path
    .relative(path.join(apiAppRoot, "src", "api"), file)
    .replace(/\\/g, "/")
    .replace(/\/route\.(ts|tsx|js|jsx)$/, "")

/**
 * Concrete URLs a route pattern can serve. `unlessBaseUrl` tests
 * `req.baseUrl`, which carries the *resolved* path, so a sellerless regex is
 * only honestly tested against substituted parameters.
 */
const sampleUrls = (pattern: string): string[] =>
  ["01JF9Z0000000000000000", "abc-123"].map((sample) =>
    pattern.replace(/\[[^/\]]+\]/g, sample)
  )

const coreSource = fs.readFileSync(coreVendorMiddlewares, "utf-8")

/**
 * Express 4 compiles an `app.use(path)` mount with `end: false`: `*` becomes
 * `(.*)` and `:name` becomes `([^/]+?)`. Reproduced rather than imported
 * because bun's isolated store does not expose `path-to-regexp` by name here.
 */
const mountMatcher = (matcher: string): RegExp =>
  new RegExp(
    "^" +
      matcher
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, "(.*)")
        .replace(/:([A-Za-z0-9_]+)/g, "([^/]+?)") +
      "(?:\\/(?=$))?(?=\\/|$)",
    "i"
  )

/**
 * The matchers in core that carry `ensureSellerMiddleware`, read out of the
 * source so a narrowed matcher is detected rather than assumed away.
 */
const sellerContextMatchers = (): string[] => {
  const found: string[] = []
  const entry = /matcher:\s*"([^"]+)"[\s\S]*?middlewares:\s*\[([\s\S]*?)\n\s{4}\],/g
  let m: RegExpExecArray | null
  while ((m = entry.exec(coreSource)) !== null) {
    if (m[2].includes("ensureSellerMiddleware")) found.push(m[1])
  }
  return found
}

/** The text of `const <name> = [ … ]`, with brackets balanced. */
const arrayLiteral = (name: string): string => {
  const open = coreSource.indexOf("[", coreSource.indexOf("const " + name + " = "))
  if (open < 0) throw new Error(`could not find ${name} in ${coreVendorMiddlewares}`)
  let depth = 0
  for (let i = open; i < coreSource.length; i++) {
    if (coreSource[i] === "[") depth++
    else if (coreSource[i] === "]" && --depth === 0) return coreSource.slice(open + 1, i)
  }
  throw new Error(`unbalanced brackets in ${name}`)
}

/**
 * Regex literals in a snippet of source. Hand-scanned rather than matched with
 * a regex: the literals contain `/` inside character classes (`[^/]+`), and an
 * earlier version of this helper quietly skipped every array's LAST element —
 * a parser that finds nothing makes this whole suite pass vacuously, which is
 * why `knownExemptions` below asserts the parse found what we know is there.
 */
const regexLiteralsIn = (src: string): RegExp[] => {
  const out: RegExp[] = []
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== "/") continue
    let body = ""
    let inClass = false
    let j = i + 1
    for (; j < src.length; j++) {
      const c = src[j]
      if (c === "\\") { body += c + src[++j]; continue }
      if (c === "[") inClass = true
      else if (c === "]") inClass = false
      else if (c === "/" && !inClass) break
      else if (c === "\n") { body = ""; break }
      body += c
    }
    if (!body) continue
    let flags = ""
    while (j + 1 < src.length && /[dgimsuvy]/.test(src[j + 1])) flags += src[++j]
    out.push(new RegExp(body, flags))
    i = j
  }
  return out
}

/**
 * Core's exemption list: the regex literals in `unauthenticatedRoutes` and
 * `sellerlessRoutes`, plus whatever `scanUnauthenticatedRoutes` would add for
 * this app (routes declaring `AUTHENTICATE = false`).
 */
const sellerlessRegexes = (): RegExp[] => {
  const out: RegExp[] = [
    ...regexLiteralsIn(arrayLiteral("unauthenticatedRoutes")),
    ...regexLiteralsIn(arrayLiteral("sellerlessRoutes")),
  ]
  // Mirror scanUnauthenticatedRoutes over this app's own vendor tree.
  for (const file of routeFiles) {
    const src = fs.readFileSync(file, "utf-8")
    if (/export\s+const\s+AUTHENTICATE\s*=\s*false/.test(src)) {
      out.push(new RegExp("^" + routePath(file).replace(/\[[^/\]]+\]/g, "[^/]+") + "$"))
    }
  }
  return out
}

/**
 * Paths core exempts today. If the parse above silently stops working, these
 * stop matching and the suite says so instead of passing on an empty list.
 */
const knownExemptions = [
  "/vendor/sellers",
  "/vendor/sellers/select",
  "/vendor/feature-flags",
  "/vendor/members/invites/accept",
  "/vendor/stores",
]

describe("uBid vendor routes · validated seller context", () => {
  it("finds the uBid vendor route tree", () => {
    expect(routeFiles.length).toBeGreaterThan(20)
  })

  it("core still registers ensureSellerMiddleware on a catch-all matcher", () => {
    // If this fails, the premise is gone and every assertion below is vacuous.
    expect(sellerContextMatchers()).toContain("/vendor/*")
  })

  it("reads core's exemption list correctly", () => {
    // Guards the guard: a parser that returns nothing would pass every
    // "not exempted" assertion below without testing anything.
    const exempt = sellerlessRegexes()
    for (const known of knownExemptions) {
      expect(
        exempt.some((re) => re.test(known)) ? known : `${known} NOT seen as exempt`
      ).toBe(known)
    }
  })

  it.each(routeFiles.map((f) => [routePath(f), f] as const))(
    "%s is covered by a seller-context matcher",
    (pattern) => {
      const matchers = sellerContextMatchers().map(mountMatcher)
      for (const url of sampleUrls(pattern)) {
        expect(
          matchers.some((re) => re.test(url))
        ).toBe(true)
      }
    }
  )

  it.each(routeFiles.map((f) => [routePath(f), f] as const))(
    "%s is NOT exempted by core's sellerlessRoutes",
    (pattern) => {
      const exempt = sellerlessRegexes()
      for (const url of sampleUrls(pattern)) {
        const hit = exempt.find((re) => re.test(url))
        // A hit means ensureSellerMiddleware is skipped for this route, so
        // nothing validates who the caller is acting as. That is the bug.
        expect(hit ? `${pattern} exempted by ${hit}` : null).toBeNull()
      }
    }
  )

  it.each(routeFiles.map((f) => [routePath(f), f] as const))(
    "%s resolves its seller only through requireSellerId",
    (_pattern, file) => {
      const src = fs.readFileSync(file, "utf-8")
      expect(src).toMatch(/requireSellerId\(req, res\)/)
      // No handler may name the header or reach into the context itself: both
      // skip the refusal that makes a missing context a 401 rather than a
      // silently unscoped query.
      expect(src).not.toMatch(/x-seller-id/i)
      expect(src).not.toMatch(/seller_context/)
      expect(src).not.toMatch(/sellerIdFrom/)

      // Every resolution must be followed by the refusal.
      const resolutions = src.match(/requireSellerId\(req, res\)/g)?.length ?? 0
      const refusals = src.match(/if \(!sellerId\) return/g)?.length ?? 0
      expect(refusals).toBe(resolutions)
    }
  )
})

describe("the resolver itself", () => {
  const src = fs.readFileSync(resolverFile, "utf-8")

  it("has no header fallback", () => {
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
    expect(code).not.toMatch(/headers/)
    expect(code).toMatch(/req\?\.seller_context\?\.seller_id \?\? null/)
  })

  it("exports no way to read a seller id without the refusal", () => {
    // `sellerIdFrom` is deliberately module-private: an exported raw reader is
    // an invitation to resolve a seller and forget to refuse.
    expect(src).not.toMatch(/export const sellerIdFrom/)
    expect(src).toMatch(/export const requireSellerId/)
  })

  it("refuses with 401 and yields null when there is no seller context", () => {
    const { requireSellerId } = require("../../../lib/ubid-import/seller")
    const json = jest.fn()
    const res = { status: jest.fn().mockReturnValue({ json }) }

    // A forged header with no validated context is not an identity.
    expect(
      requireSellerId({ headers: { "x-seller-id": "sel_victim" } }, res)
    ).toBeNull()
    expect(res.status).toHaveBeenCalledWith(401)
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ type: "unauthorized" })
    )
  })

  it("returns the validated seller id from the context", () => {
    const { requireSellerId } = require("../../../lib/ubid-import/seller")
    const res = { status: jest.fn() }
    const req = {
      seller_context: { seller_id: "sel_mine" },
      headers: { "x-seller-id": "sel_victim" },
    }
    // The context wins outright; the header is never consulted.
    expect(requireSellerId(req, res)).toBe("sel_mine")
    expect(res.status).not.toHaveBeenCalled()
  })
})
