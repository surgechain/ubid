/**
 * The audit is only worth its exit code if it fires on the thing it claims to
 * fire on and stays quiet on prose about that thing. So this file has three
 * jobs:
 *
 *   1. prove each rule catches a real shape, and that comments and SQL strings
 *      do not produce it;
 *   2. prove the three outcomes are kept apart, and that "could not check"
 *      cannot exit 0;
 *   3. hold the gate against THIS repository — no static violation, no stale
 *      acknowledgement, and the two constants restated in acknowledged.ts still
 *      agreeing with the code they were copied from.
 *
 * Job 3 is the one that rots. A digest-keyed waiver list is only honest while
 * something checks that every waiver still matches a line.
 */

import fs from "fs"
import path from "path"

import {
  ACKNOWLEDGED_HITS,
  FLAG_BACKING,
  MEASURABLE_MISSION_KEYS,
  WELCOME_WHEEL_KEY,
  acknowledgementFor,
  backingFor,
} from "../acknowledged"
import { checkFlags, missingObjects, type SqlRunner } from "../live"
import {
  countedLines,
  digestFor,
  logicalLines,
  scanFile,
  stripNoise,
  tokensOf,
} from "../rules"
import { filesUnder, runStaticPass } from "../scan"
import { SURFACES } from "../surfaces"
import { combine } from "../verdict"

const REPO = path.resolve(__dirname, "../../../../../..")
const LIB = path.resolve(__dirname, "..")

const rulesOf = (source: string, file = "apps/api/src/lib/ubid-engagement/x.ts") =>
  scanFile(file, source).map((h) => h.rule)

const code = (source: string) =>
  stripNoise(source)
    .map((l) => l.text)
    .join("\n")

describe("stripNoise — prose and SQL are not code", () => {
  it("removes a line comment, so a doc comment naming the rule does not fail it", () => {
    const source = `// There is no Math.random in this component.\nconst a = 1\n`
    expect(code(source)).not.toContain("Math.random")
    expect(rulesOf(source)).toEqual([])
  })

  it("removes a block comment spanning lines, keeping the line count", () => {
    const source = `/**\n * Math.random is forbidden here.\n */\nconst a = 1\n`
    expect(stripNoise(source)).toHaveLength(5)
    expect(rulesOf(source)).toEqual([])
  })

  it("removes a SQL template body, so COALESCE(sum(x), 0) is not a zero-for-unknown", () => {
    const source =
      "const q = await knex.raw(`SELECT COALESCE(sum(oi.quantity), 0) AS sold FROM x`)\n"
    expect(rulesOf(source)).toEqual([])
  })

  it("KEEPS a template interpolation, because that is code a figure can hide in", () => {
    const source = "const label = `only ${Math.max(3, stock)} left`\n"
    expect(code(source)).toContain("Math.max(3, stock)")
    expect(rulesOf(source)).toContain("DISPLAY_FLOOR")
  })

  it("removes quoted strings but not the expression around them", () => {
    const source = `const x = Math.max(2, count) + "sold ?? 0"\n`
    expect(rulesOf(source)).toEqual(["DISPLAY_FLOOR"])
  })
})

describe("logicalLines — an expression split across lines is still one expression", () => {
  it("joins while parentheses are open and reports the first line", () => {
    const joined = logicalLines(stripNoise("a(\n  1,\n  2\n)\nb()\n"))
    expect(joined[0].line).toBe(1)
    expect(joined[0].span).toBe(4)
    expect(joined[0].text.replace(/\s+/g, "")).toBe("a(1,2)")
  })

  it("catches a floor whose literal is on the next physical line", () => {
    expect(rulesOf("const n = Math.max(\n  1,\n  configured\n)\n")).toEqual([
      "DISPLAY_FLOOR",
    ])
  })

  it("reports the innermost line only, not every call that encloses it", () => {
    const source = "res.json({\n  a: 1,\n  sold: Number(r.sold ?? 0),\n})\n"
    const hits = scanFile("apps/api/src/api/store/ubid/x/route.ts", source).filter(
      (h) => h.rule === "ZERO_FOR_UNKNOWN"
    )
    expect(hits).toHaveLength(1)
    expect(hits[0].line).toBe(3)
  })
})

describe("the six rules fire on the shape they name", () => {
  it("MATH_RANDOM", () => {
    expect(rulesOf("const viewers = Math.floor(Math.random() * 20) + 5\n")).toContain(
      "MATH_RANDOM"
    )
  })

  it("DISPLAY_FLOOR — a literal floor under a count", () => {
    expect(rulesOf("const shown = Math.max(7, realCarts)\n")).toContain("DISPLAY_FLOOR")
  })

  it("DISPLAY_FLOOR — stays quiet when both operands are real figures", () => {
    expect(rulesOf("const shown = Math.min(counted, target)\n")).toEqual([])
  })

  it("ZERO_FOR_UNKNOWN — both ?? and ||", () => {
    expect(rulesOf("const sold = row.sold ?? 0\n")).toContain("ZERO_FOR_UNKNOWN")
    expect(rulesOf("const sold = row.sold || 0\n")).toContain("ZERO_FOR_UNKNOWN")
  })

  it("ZERO_FOR_UNKNOWN — a null default is the honest shape and does not fire", () => {
    expect(rulesOf("const sold = row.sold ?? null\n")).toEqual([])
  })

  it("CATCH_RETURNS_ZERO — the defect that made 'N sold' silently zero", () => {
    const source = "try {\n  return read()\n} catch {\n  return 0\n}\n"
    expect(rulesOf(source)).toContain("CATCH_RETURNS_ZERO")
  })

  it("CATCH_RETURNS_ZERO — fires on an object with a zero count too", () => {
    const source = "try {\n  return read()\n} catch {\n  return { sold: 0 }\n}\n"
    expect(rulesOf(source)).toContain("CATCH_RETURNS_ZERO")
  })

  it("CATCH_RETURNS_ZERO — returning null is the fix, and passes", () => {
    const source = "try {\n  return read()\n} catch {\n  return null\n}\n"
    expect(rulesOf(source)).toEqual([])
  })

  it("CATCH_RETURNS_ZERO — a 0 after the handler closes is not in the handler", () => {
    const source = "try {\n  f()\n} catch {\n  return null\n}\nreturn 0\n"
    expect(rulesOf(source)).toEqual([])
  })

  it("DISCOUNT_OUTSIDE_GUARD — a percentage computed by hand", () => {
    expect(
      rulesOf("const discount_pct = ((was_minor - now_minor) * 100) / was_minor\n")
    ).toContain("DISCOUNT_OUTSIDE_GUARD")
  })

  it("DISCOUNT_OUTSIDE_GUARD — a was-price multiplied by 100 anywhere", () => {
    expect(rulesOf("const pct = (reference_price * 100) / current\n")).toContain(
      "DISCOUNT_OUTSIDE_GUARD"
    )
  })

  it("DISCOUNT_OUTSIDE_GUARD — passing the guard's own result through does not fire", () => {
    expect(
      rulesOf("const { discount_pct } = await substantiateDiscount(knex, id, now, since)\n")
    ).toEqual([])
  })

  it("CLIENT_CLOCK_TIMER — only in a storefront file that actually ticks", () => {
    const ticking = "const id = setInterval(() => {\n  const t = Date.now()\n}, 1000)\n"
    expect(
      rulesOf(ticking, "apps/storefront/src/components/ubid-scarcity/T.tsx")
    ).toContain("CLIENT_CLOCK_TIMER")
    // Same text on the server: there is no device clock to be wrong.
    expect(rulesOf(ticking, "apps/api/src/lib/ubid-engagement/x.ts")).not.toContain(
      "CLIENT_CLOCK_TIMER"
    )
    // A storefront file with a clock but no timer is not a countdown.
    expect(
      rulesOf(
        "const t = Date.now()\n",
        "apps/storefront/src/components/ubid-scarcity/T.tsx"
      )
    ).toEqual([])
  })
})

describe("digests — a waiver survives a move and dies on an edit", () => {
  const file = "apps/api/src/lib/ubid-engagement/x.ts"

  it("is the same for the same text regardless of indentation or line", () => {
    expect(digestFor("MATH_RANDOM", file, "const a = Math.random()")).toBe(
      digestFor("MATH_RANDOM", file, "    const a   =  Math.random()  ")
    )
  })

  it("changes when the line changes", () => {
    expect(digestFor("MATH_RANDOM", file, "const a = Math.random()")).not.toBe(
      digestFor("MATH_RANDOM", file, "const a = Math.random() * 2")
    )
  })

  it("changes when the file changes, so a waiver cannot follow a copy-paste", () => {
    expect(digestFor("MATH_RANDOM", file, "x")).not.toBe(
      digestFor("MATH_RANDOM", "apps/api/src/lib/ubid-missions/y.ts", "x")
    )
  })

  it("changes when the rule changes", () => {
    expect(digestFor("MATH_RANDOM", file, "x")).not.toBe(
      digestFor("DISPLAY_FLOOR", file, "x")
    )
  })
})

describe("outcomes — three states, and could-not-check never passes", () => {
  const base = {
    coverage: [],
    emptySurfaces: [],
    seenDigests: new Set(ACKNOWLEDGED_HITS.map((a) => a.digest)),
    orphanFlagDeclarations: [],
    flagsExamined: [],
    flagsDisabled: [],
    staticOnly: false,
  }

  const finding = (status: "VIOLATION" | "ACKNOWLEDGED" | "COULD_NOT_CHECK") =>
    ({
      pass: "STATIC" as const,
      rule: "MATH_RANDOM" as const,
      status,
      where: "x.ts:1",
      detail: "",
      digest: "",
      why: status === "ACKNOWLEDGED" ? "because" : null,
      remedy: "",
    })

  it("passes when everything examined holds", () => {
    const r = combine({ ...base, findings: [finding("ACKNOWLEDGED")] })
    expect(r.outcome).toBe("HONEST")
    expect(r.exitCode).toBe(0)
  })

  it("fails on a violation", () => {
    const r = combine({ ...base, findings: [finding("VIOLATION")] })
    expect(r.outcome).toBe("DISHONEST")
    expect(r.exitCode).toBe(1)
  })

  it("reports NOT_CHECKED, never 0, when something was not examined", () => {
    const r = combine({ ...base, findings: [finding("COULD_NOT_CHECK")] })
    expect(r.outcome).toBe("NOT_CHECKED")
    expect(r.exitCode).toBe(3)
  })

  it("lets could-not-check outrank a violation, and still prints the violation", () => {
    const r = combine({
      ...base,
      findings: [finding("VIOLATION"), finding("COULD_NOT_CHECK")],
    })
    expect(r.exitCode).toBe(3)
    expect(r.findings.filter((f) => f.status === "VIOLATION")).toHaveLength(1)
  })

  it("cannot pass with --static-only: half the audit did not run", () => {
    const r = combine({ ...base, findings: [], staticOnly: true })
    expect(r.outcome).toBe("NOT_CHECKED")
    expect(r.exitCode).toBe(3)
  })

  it("names an acknowledgement the scan no longer produces", () => {
    const r = combine({ ...base, findings: [], seenDigests: new Set<string>() })
    expect(r.staleAcknowledgements.length).toBe(ACKNOWLEDGED_HITS.length)
  })

  it("turns an acknowledged hit back into a violation when its digest is unknown", () => {
    expect(acknowledgementFor("0000000000000000")).toBeNull()
    expect(acknowledgementFor(ACKNOWLEDGED_HITS[0].digest)).not.toBeNull()
  })
})

describe("a declared surface that vanished is COULD NOT CHECK, not a pass", () => {
  it("reports an empty surface rather than skipping it", () => {
    const empty = runStaticPass(path.join(REPO, "ops", "honesty"))
    expect(empty.emptySurfaces).toHaveLength(SURFACES.length)
    expect(empty.findings.every((f) => f.status === "COULD_NOT_CHECK")).toBe(true)
    expect(
      combine({
        ...empty,
        orphanFlagDeclarations: [],
        flagsExamined: [],
        flagsDisabled: [],
        staticOnly: false,
      }).exitCode
    ).toBe(3)
  })

  it("excludes specs, which build their own fixtures", () => {
    const files = filesUnder(REPO, "apps/api/src/lib/ubid-engagement")
    expect(files.length).toBeGreaterThan(0)
    expect(files.some((f) => f.includes("__tests__"))).toBe(false)
  })
})

describe("the live pass", () => {
  const fake = (
    handlers: Array<(sql: string) => Record<string, unknown>[] | null>
  ): SqlRunner => ({
    query: async (text: string) => {
      for (const h of handlers) {
        const rows = h(text)
        if (rows !== null) return { rows }
      }
      throw new Error(`unexpected query: ${text.slice(0, 60)}`)
    },
  })

  const flagRows = (rows: Array<[string, boolean]>) => (sql: string) =>
    sql.includes("FROM ubid_engagement_flag")
      ? rows.map(([key, enabled]) => ({ key, enabled, config: "{}" }))
      : null

  const catalogue = (relations: string[], columns: string[]) => (sql: string) => {
    if (sql.includes("FROM pg_class")) return relations.map((name) => ({ name }))
    if (sql.includes("information_schema.columns"))
      return columns.map((c) => {
        const [table_name, column_name] = c.split(".")
        return { table_name, column_name }
      })
    return null
  }

  it("does not examine a disabled flag, and says so", async () => {
    const result = await checkFlags(fake([flagRows([["welcome_wheel", false]])]))
    expect(result.findings).toHaveLength(0)
    expect(result.disabledFlags).toEqual(["welcome_wheel"])
    expect(result.examinedFlags).toEqual([])
  })

  it("reports an enabled flag with no declared backing as COULD NOT CHECK", async () => {
    const result = await checkFlags(fake([flagRows([["brand_new_badge", true]])]))
    expect(result.findings).toHaveLength(1)
    expect(result.findings[0].status).toBe("COULD_NOT_CHECK")
    expect(result.findings[0].rule).toBe("FLAG_UNDECLARED")
    // An undeclared flag is reported, NOT counted as examined.
    expect(result.examinedFlags).toEqual([])
  })

  it("reports an enabled flag whose backing relation is absent as a VIOLATION", async () => {
    const result = await checkFlags(
      fake([flagRows([["low_stock_badge", true]]), catalogue([], [])])
    )
    expect(result.findings).toHaveLength(1)
    expect(result.findings[0].status).toBe("VIOLATION")
    expect(result.findings[0].detail).toContain("offer_inventory_item")
    expect(result.examinedFlags).toEqual(["low_stock_badge"])
  })

  it("notices an absent COLUMN, not just an absent table", async () => {
    const absent = await missingObjects(
      fake([catalogue(["inventory_level"], ["inventory_level.id"])]),
      ["inventory_level.stocked_quantity"]
    )
    expect(absent).toEqual(["inventory_level.stocked_quantity"])
  })

  it("fails welcome_wheel when the published odds do not total 1,000,000 ppm", async () => {
    const backing = backingFor("welcome_wheel")
    expect(backing?.assertion).toBeDefined()
    expect(backing?.assertion?.verdict({ prizes: 4, total_ppm: 999_999 })).toContain(
      "999,999"
    )
    expect(backing?.assertion?.verdict({ prizes: 0, total_ppm: 0 })).toContain(
      "nothing to win"
    )
    expect(backing?.assertion?.verdict({ prizes: 4, total_ppm: 1_000_000 })).toBeNull()
  })

  it("fails welcome_wheel when a prize nothing can deliver is on the wheel", async () => {
    // The gap this closes: the odds can total exactly 1,000,000 while the
    // wheel is shut to every shopper, because a COUPON prize makes it
    // unpublishable and the route answers "closed". Reporting that as green
    // meant the one automated check over this feature said all was well while
    // nobody could use it, and only a line in a log file said why.
    const verdict = backingFor("welcome_wheel")?.assertion?.verdict
    expect(verdict).toBeDefined()

    const shut = verdict?.({
      prizes: 5,
      total_ppm: 1_000_000,
      undeliverable: 1,
      undeliverable_labels: "20% off your next order",
    })
    expect(shut).toContain("20% off your next order")
    expect(shut).toContain("COUPON")

    // A sound wheel still passes.
    expect(
      verdict?.({
        prizes: 4,
        total_ppm: 1_000_000,
        undeliverable: 0,
        undeliverable_labels: null,
      })
    ).toBeNull()

    // Odds still outrank it: a wheel that is both unbalanced and undeliverable
    // reports the arithmetic, which is the fault that makes the table a lie.
    expect(
      verdict?.({
        prizes: 5,
        total_ppm: 999_999,
        undeliverable: 1,
        undeliverable_labels: "20% off",
      })
    ).toContain("999,999")
  })

  it("fails missions when an enabled mission has no counting query", async () => {
    const verdict = backingFor("missions")?.assertion?.verdict
    expect(verdict?.({ keys: "browse_5,invent_a_number" })).toContain("invent_a_number")
    expect(verdict?.({ keys: MEASURABLE_MISSION_KEYS.join(",") })).toBeNull()
  })

  it("treats an unreadable flag table as COULD NOT CHECK", async () => {
    const result = await checkFlags(fake([() => null]))
    expect(result.findings[0].status).toBe("COULD_NOT_CHECK")
  })

  it("is read-only: no write statement appears anywhere in the library", () => {
    for (const name of fs.readdirSync(LIB)) {
      if (!name.endsWith(".ts")) continue
      const source = code(fs.readFileSync(path.join(LIB, name), "utf8"))
      expect(source).not.toMatch(/\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i)
    }
  })
})

describe("the gate, against this repository", () => {
  const result = runStaticPass(REPO)
  const report = combine({
    ...result,
    orphanFlagDeclarations: [],
    flagsExamined: [],
    flagsDisabled: [],
    staticOnly: false,
  })

  it("examines every declared surface", () => {
    expect(result.emptySurfaces).toEqual([])
    expect(result.coverage).toHaveLength(SURFACES.length)
    expect(result.coverage.every((c) => c.files > 0 && c.lines > 0)).toBe(true)
  })

  it("finds no unacknowledged scarcity, timer or discount shape", () => {
    const violations = report.findings.filter((f) => f.status === "VIOLATION")
    expect(
      violations.map((f) => `${f.where} [${f.rule}] ${f.detail}`)
    ).toEqual([])
  })

  it("has no acknowledgement left matching nothing", () => {
    expect(report.staleAcknowledgements).toEqual([])
  })

  it("has no acknowledgement without a reason", () => {
    for (const a of ACKNOWLEDGED_HITS) {
      expect(a.why.length).toBeGreaterThan(40)
      expect(a.where).toMatch(/^apps\/.+\.tsx?:\d+/)
    }
  })

  /**
   * MEASURABLE_MISSION_KEYS and WELCOME_WHEEL_KEY are copies of values that
   * live in modules this library may not import from. A copy with nothing
   * checking it is how two sources of truth begin, so the originals are read
   * here as text.
   */
  it("restates the mission counters that progress.ts actually implements", () => {
    const source = fs.readFileSync(
      path.join(REPO, "apps/api/src/lib/ubid-missions/progress.ts"),
      "utf8"
    )
    const block = /const COUNTERS: Record<string, Counter> = \{([^}]*)\}/.exec(source)
    expect(block).not.toBeNull()
    const implemented = [...(block as RegExpExecArray)[1].matchAll(/^\s*(\w+)\s*:/gm)]
      .map((m) => m[1])
      .sort()
    expect(implemented).toEqual([...MEASURABLE_MISSION_KEYS].sort())
  })

  it("restates the wheel key the store route actually spins", () => {
    const source = fs.readFileSync(
      path.join(REPO, "apps/api/src/api/store/ubid/wheel/route.ts"),
      "utf8"
    )
    expect(source).toContain(`WELCOME_WHEEL_KEY = "${WELCOME_WHEEL_KEY}"`)
  })

  it("declares backing for every flag the migrations seed", () => {
    const dir = path.join(REPO, "ops", "migrations")
    const seeded = new Set<string>()
    for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".sql"))) {
      const sql = fs.readFileSync(path.join(dir, name), "utf8")
      const inserts = sql.split(/INSERT INTO ubid_engagement_flag/).slice(1)
      for (const chunk of inserts) {
        const upTo = chunk.split(/ON CONFLICT/)[0]
        for (const m of upTo.matchAll(/\(\s*'([a-z0-9_]+)'\s*,/g)) seeded.add(m[1])
      }
    }
    expect(seeded.size).toBeGreaterThan(10)
    const undeclared = [...seeded].filter((k) => backingFor(k) === null).sort()
    expect(undeclared).toEqual([])
  })

  it("declares no backing for a flag that is not seeded anywhere", () => {
    expect(FLAG_BACKING.map((f) => f.key)).toHaveLength(
      new Set(FLAG_BACKING.map((f) => f.key)).size
    )
    for (const entry of FLAG_BACKING) {
      expect(entry.requires.length).toBeGreaterThan(0)
      expect(entry.why.length).toBeGreaterThan(40)
    }
  })
})

describe("helpers", () => {
  it("splits identifiers the way a reader reads them", () => {
    expect(tokensOf("sold_24h")).toContain("sold")
    expect(tokensOf("cartsNow")).toEqual(expect.arrayContaining(["carts", "now"]))
  })

  it("counts only lines with code left in them", () => {
    expect(countedLines("// a\n\nconst a = 1\n")).toBe(1)
  })
})
