/**
 * ADR-010 §2 made a promise: J&T is the FIRST carrier, never the ONLY one.
 *
 * A design commitment that lives only in prose erodes — someone adds a
 * `JT_AREA_CODE` to a shared helper "just for now" and the abstraction is gone
 * without a single review comment. This is that promise as an executable
 * check, and it is deliberately mechanical.
 */

import fs from "fs"
import path from "path"

const ROOT = path.join(__dirname, "../../../../../..")

/** Carrier names that must never appear outside their own adapter module. */
const CARRIER_TOKENS = [
  /\bj&t\b/i,
  /\bjtexpress\b/i,
  /\bjt_express\b/i,
  /\bJT_[A-Z_]+\b/,
  /\bninjavan\b/i,
  /\bninja_van\b/i,
  /\blbc[_-]?express\b/i,
  /\bflash[_-]?express\b/i,
]

/** A carrier's own module may of course name itself. */
const ALLOWED_DIRS = [
  "lib/ubid-shipping/carrier/",
  "modules/ubid-carrier-",
]

const walk = (dir: string, out: string[] = []): string[] => {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name === "dist" || e.name === ".medusa" || e.name.startsWith(".")) {
      continue
    }
    const full = path.join(dir, e.name)
    if (e.isDirectory()) walk(full, out)
    else if (/\.(ts|tsx|js|mjs)$/.test(e.name)) out.push(full)
  }
  return out
}

describe("carrier isolation — J&T first, not J&T only", () => {
  const files = walk(path.join(ROOT, "apps/api/src"))

  it("finds the shipping source to scan (a vacuous pass is not a pass)", () => {
    // Positive control: if the walk returned nothing, the check below would
    // pass by scanning zero files and prove exactly nothing.
    expect(files.length).toBeGreaterThan(50)
    expect(files.some((f) => f.includes("lib/ubid-shipping/"))).toBe(true)
  })

  it("no carrier-specific token appears in shared marketplace code", () => {
    const offenders: string[] = []
    for (const file of files) {
      const rel = path.relative(ROOT, file)
      if (ALLOWED_DIRS.some((d) => rel.includes(d))) continue
      // The isolation test itself names carriers; that is its whole job.
      if (rel.includes("carrier-isolation")) continue
      const body = fs.readFileSync(file, "utf8")
      for (const token of CARRIER_TOKENS) {
        if (token.test(body)) offenders.push(`${rel} :: ${token}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it("the shared carrier contract knows nothing about any specific carrier", () => {
    const base = fs.readFileSync(
      path.join(ROOT, "apps/api/src/lib/ubid-shipping/carrier/base.ts"), "utf8")
    for (const token of CARRIER_TOKENS) expect(token.test(base)).toBe(false)
    // It does define the seam every carrier plugs into.
    expect(base).toContain("interface UbidCarrier")
    expect(base).toContain("registerCarrier")
  })

  it("nothing outside the shipping lane imports a carrier adapter directly", () => {
    const offenders: string[] = []
    for (const file of files) {
      const rel = path.relative(ROOT, file)
      if (rel.includes("lib/ubid-shipping/")) continue
      const body = fs.readFileSync(file, "utf8")
      if (/from\s+["'][^"']*carrier\/(mock-ph|jt|lbc|ninjavan)/.test(body)) offenders.push(rel)
    }
    expect(offenders).toEqual([])
  })
})
