/**
 * Can the withheld migrations be applied without closing the storefront?
 *
 * Three claims are under test here and none of them is about arithmetic:
 *
 *   1. The activation is ONE transaction. A plan with two COMMITs has a
 *      committed instant in which PH is governed and unruled, which refuses
 *      every PH cart — so the shape of the emitted SQL is the safety property,
 *      and it is asserted as such.
 *   2. No default is smuggled in. The rate, the pricing mode, the TIN, the
 *      registration status and the exempt treatment are the owner's, and these
 *      tests assert that every surface refuses to proceed without them rather
 *      than filling one in. The rate used below is a TEST FIXTURE and appears
 *      nowhere in the runbook, the library or the migrations.
 *   3. The pre-flight tells the truth about an unapplied database — including
 *      that it has NOT assessed the precision exposure when no rate was given,
 *      rather than reporting a comfortable zero.
 *
 * No database and no Medusa. Every file read here is a real file in
 * ops/migrations, so a change to one of them that breaks the splice fails here.
 */

import fs from "fs"
import path from "path"

import {
  ACTIVATION_MIGRATION,
  activationBody,
  ActivationPlanRefused,
  buildActivationPlan,
  parseRuling,
  preflight,
  PH_VAT_MIGRATION,
  renderPreflight,
  ratePercentOf,
  RULING_PLACEHOLDER,
  seededJurisdictions,
  stripOuterTransaction,
  substituteParameters,
  WITHHELD_MIGRATIONS,
} from "../index"
import type { RulingInput, SqlRunner } from "../index"
import { buildExpectations } from "../../ubid-schema-guard/parse"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const read = (file: string): string =>
  fs.readFileSync(path.join(MIGRATIONS, file), "utf8")

/** TEST FIXTURE ONLY. Not a ruling, not a default, read by nothing in the lib. */
const FIXTURE: RulingInput = {
  jurisdiction: "PH",
  scope: "STANDARD",
  rate_bps: 1200,
  pricing_mode: "EXCLUSIVE",
  statutory_taxpayer: "MARKETPLACE",
  registration_state: "VAT_REGISTERED",
  tin: "000-000-000-00000",
  ruling_ref: "TEST-FIXTURE",
  ruled_by: "unit-test",
  tax_rate_id: "txrate_ph_std",
  tax_rate_code: "PH_VAT",
  tax_rate_name: "Philippine VAT",
}

const asInput = (ruling: RulingInput): Record<string, unknown> => ({ ...ruling })

describe("a ruling is complete or it is refused — nothing is defaulted", () => {
  it("accepts the full fixture", () => {
    const result = parseRuling(asInput(FIXTURE))
    expect("ruling" in result).toBe(true)
  })

  it.each([
    "rate_bps",
    "pricing_mode",
    "statutory_taxpayer",
    "registration_state",
    "tin",
    "ruling_ref",
    "ruled_by",
  ] as const)("refuses when %s is missing, and names it", (field) => {
    const input = asInput(FIXTURE)
    delete input[field]
    const result = parseRuling(input)
    if (!("problems" in result)) throw new Error("expected a refusal")
    expect(result.problems.join(" ")).toContain(field)
  })

  it("never reads a missing rate as zero", () => {
    const input = asInput(FIXTURE)
    delete input.rate_bps
    const result = parseRuling(input)
    if (!("problems" in result)) throw new Error("expected a refusal")
    expect(result.problems.join(" ")).toMatch(/absent rate is not read as zero/)
  })

  it("accepts an EXPLICIT zero rate — a ruled zero is a real ruling", () => {
    const result = parseRuling({ ...asInput(FIXTURE), rate_bps: 0 })
    if ("problems" in result) throw new Error(result.problems.join("; "))
    expect(result.ruling.rate_bps).toBe(0)
  })

  it("refuses every parameter left as the placeholder sentinel", () => {
    const input = asInput(FIXTURE)
    input.rate_bps = RULING_PLACEHOLDER
    input.tin = RULING_PLACEHOLDER
    const result = parseRuling(input)
    if (!("problems" in result)) throw new Error("expected a refusal")
    expect(result.problems.filter((p) => p.includes(RULING_PLACEHOLDER))).toHaveLength(2)
  })

  it("refuses a percentage where basis points are required, rather than guessing", () => {
    const result = parseRuling({ ...asInput(FIXTURE), rate_bps: "12%" })
    if (!("problems" in result)) throw new Error("expected a refusal")
    expect(result.problems.join(" ")).toMatch(/whole number of basis points/)
  })

  it("refuses a fractional basis-point figure rather than rounding a tax RATE", () => {
    const result = parseRuling({ ...asInput(FIXTURE), rate_bps: "1200.5" })
    expect("problems" in result).toBe(true)
  })

  it("refuses a rate above 100%", () => {
    const result = parseRuling({ ...asInput(FIXTURE), rate_bps: 10_001 })
    expect("problems" in result).toBe(true)
  })

  it("refuses a nonzero rate on a scope that is zero by definition", () => {
    const result = parseRuling({ ...asInput(FIXTURE), scope: "ZERO_RATED" })
    if (!("problems" in result)) throw new Error("expected a refusal")
    expect(result.problems.join(" ")).toMatch(/zero by definition/)
  })

  it("refuses charging VAT while recording that the taxpayer is not registered", () => {
    for (const state of ["NOT_REGISTERED", "NON_VAT"]) {
      const result = parseRuling({ ...asInput(FIXTURE), registration_state: state })
      expect("problems" in result).toBe(true)
    }
  })

  it("refuses UNKNOWN registration — that is the absence of the ruling, not a value", () => {
    const result = parseRuling({ ...asInput(FIXTURE), registration_state: "UNKNOWN" })
    expect("problems" in result).toBe(true)
  })

  it("collects every problem at once rather than one per round-trip", () => {
    const result = parseRuling({})
    if (!("problems" in result)) throw new Error("expected a refusal")
    expect(result.problems.length).toBeGreaterThanOrEqual(10)
  })

  it("derives the upstream percentage from the ruled basis points, never the reverse", () => {
    expect(ratePercentOf(1200)).toBe("12")
    expect(ratePercentOf(0)).toBe("0")
    expect(ratePercentOf(1250)).toBe("12.5")
  })
})

describe("the activation plan is ONE transaction", () => {
  const plan = buildActivationPlan({ migrationsDir: MIGRATIONS, ruling: FIXTURE, by: "spec" })

  it("has exactly one top-level BEGIN and one top-level COMMIT", () => {
    expect(plan.sql.match(/^BEGIN\s*;\s*$/gim)).toHaveLength(1)
    expect(plan.sql.match(/^COMMIT\s*;\s*$/gim)).toHaveLength(1)
  })

  it("splices all three withheld migrations, in apply order", () => {
    expect(plan.migrations).toEqual([...WITHHELD_MIGRATIONS])
    const positions = WITHHELD_MIGRATIONS.map((m) => plan.sql.indexOf(`──── ${m} ────`))
    expect(positions.every((p) => p > 0)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
  })

  it("carries the DDL those migrations declare", () => {
    expect(plan.sql).toContain("CREATE TABLE IF NOT EXISTS ubid_tax_policy")
    expect(plan.sql).toContain("CREATE CONSTRAINT TRIGGER ubid_tax_policy_active_is_chargeable_trg")
    expect(plan.sql).toContain("ubid_tax_rate_needs_active_policy")
  })

  it("defers the constraints the whole safety property rests on", () => {
    expect(plan.sql).toContain("SET CONSTRAINTS ALL DEFERRED;")
  })

  it("leaves no unsubstituted psql reference to reach a live transaction", () => {
    expect(plan.sql).not.toMatch(/:'[A-Za-z_]/)
  })

  it("substitutes no placeholder as a ruled VALUE", () => {
    // The sentinel must never be what gets written. Every assignment in the
    // emitted SQL takes the operator's parameter, so a sentinel on the
    // right-hand side of one would be a placeholder reaching a committed ruling.
    expect(plan.sql).not.toMatch(new RegExp(`=\\s*(btrim\\()?'${RULING_PLACEHOLDER}'`))
  })

  it("keeps the placeholder refusals, so the psql path is still guarded", () => {
    // They are unreachable on this path — parseRuling refused the sentinel long
    // before a plan existed — and they are the only guard an operator running
    // the runbook through psql has, so the splice must not strip them.
    expect(plan.sql).toContain(`'${RULING_PLACEHOLDER}'`)
    expect(plan.sql).toMatch(/REFUSING: ubid_rate_bps is unset or still the placeholder/)
  })

  it("rules the jurisdiction the operator passed and nothing else", () => {
    expect(plan.sql).toContain("'PH'")
    expect(plan.sql).toContain("'1200'")
    expect(plan.sql).toContain("'EXCLUSIVE'")
  })

  it("records the three applies in the ledger inside the same transaction", () => {
    expect(plan.sql).toContain("INSERT INTO ubid_migration")
    const ledgerAt = plan.sql.indexOf("INSERT INTO ubid_migration")
    const commitAt = plan.sql.search(/^COMMIT\s*;\s*$/im)
    expect(ledgerAt).toBeLessThan(commitAt)
  })

  it("emits a psql variant that stops on the first error", () => {
    expect(plan.psql.startsWith("\\set ON_ERROR_STOP on")).toBe(true)
  })

  it("can emit the ruling half alone, with no DDL, for a re-activation", () => {
    const rulingOnly = buildActivationPlan({
      migrationsDir: MIGRATIONS,
      ruling: FIXTURE,
      rulingOnly: true,
    })
    expect(rulingOnly.migrations).toHaveLength(0)
    expect(rulingOnly.sql).not.toContain("CREATE TABLE IF NOT EXISTS ubid_tax_policy")
    expect(rulingOnly.sql.match(/^COMMIT\s*;\s*$/gim)).toHaveLength(1)
  })

  it("escapes an apostrophe in a ruled value rather than breaking the SQL", () => {
    const quoted = buildActivationPlan({
      migrationsDir: MIGRATIONS,
      ruling: { ...FIXTURE, ruled_by: "O'Brien" },
    })
    expect(quoted.sql).toContain("'O''Brien'")
  })
})

describe("the splice refuses what it does not understand", () => {
  it("refuses a file with no top-level transaction", () => {
    expect(() => stripOuterTransaction("SELECT 1;\n", "fake.sql")).toThrow(ActivationPlanRefused)
  })

  it("refuses a file with two COMMITs", () => {
    expect(() =>
      stripOuterTransaction("BEGIN;\nSELECT 1;\nCOMMIT;\nCOMMIT;\n", "fake.sql")
    ).toThrow(/1 top-level BEGIN and 2 top-level COMMIT/)
  })

  it("does not mistake a plpgsql BEGIN for a transaction", () => {
    const body = stripOuterTransaction(read("2026-12-25-ubid-tax-governance.sql"), "g.sql")
    expect(body).toContain("LANGUAGE plpgsql")
    expect(body.match(/^BEGIN\s*;\s*$/gim)).toBeNull()
  })

  it("refuses a runbook with no body markers", () => {
    expect(() => activationBody("-- nothing here\n")).toThrow(/body markers/)
  })

  it("refuses a parameter the ruling cannot supply, rather than passing it through", () => {
    expect(() => substituteParameters("SELECT :'ubid_invented';", FIXTURE)).toThrow(
      /cannot supply/
    )
  })
})

describe("no policy default is smuggled into the runbook", () => {
  const runbook = read(ACTIVATION_MIGRATION)
  const body = activationBody(runbook)

  it("writes every ruled column from a parameter, never a literal", () => {
    for (const parameter of [
      "ubid_rate_bps",
      "ubid_pricing_mode",
      "ubid_statutory_taxpayer",
      "ubid_registration_state",
      "ubid_tin",
      "ubid_ruling_ref",
      "ubid_ruled_by",
    ]) {
      expect(body).toContain(`:'${parameter}'`)
    }
  })

  it("contains no rate literal of its own", () => {
    // The ruled columns are only ever assigned from :'ubid_rate_bps'. A numeric
    // literal assigned to rate_bps, or a bare INCLUSIVE/EXCLUSIVE assignment,
    // would be a default wearing a runbook's clothes.
    expect(body).not.toMatch(/rate_bps\s*=\s*\d/)
    expect(body).not.toMatch(/pricing_mode\s*=\s*'(INCLUSIVE|EXCLUSIVE)'/)
  })

  it("refuses each placeholder by name", () => {
    for (const parameter of [
      "ubid_rate_bps",
      "ubid_pricing_mode",
      "ubid_tin",
      "ubid_ruling_ref",
      "ubid_ruled_by",
    ]) {
      expect(body).toMatch(new RegExp(`REFUSING: ${parameter}`))
    }
  })

  it("checks to_regclass before any statement references ubid_tax_policy", () => {
    const guardAt = body.indexOf("to_regclass('public.ubid_tax_policy')")
    const firstRef = body.search(/FROM ubid_tax_policy|UPDATE ubid_tax_policy/)
    expect(guardAt).toBeGreaterThan(-1)
    expect(guardAt).toBeLessThan(firstRef)
  })

  it("does not opt a jurisdiction in — it rules a row a migration created", () => {
    expect(body).not.toMatch(/INSERT\s+INTO\s+ubid_tax_policy/i)
    expect(body).toMatch(/does not opt a country in/)
  })

  it("derives the upstream rate from the ruled basis points", () => {
    expect(body).toContain("(:'ubid_rate_bps')::numeric / 100")
  })
})

describe("what the migration would govern is read from the migration", () => {
  it("finds PH and its three scopes in the withheld file", () => {
    const seeded = seededJurisdictions(read(PH_VAT_MIGRATION))
    expect([...seeded.keys()]).toEqual(["PH"])
    expect(seeded.get("PH")).toEqual(["STANDARD", "ZERO_RATED", "EXEMPT"])
  })

  it("returns an empty map for a file with no seed, so the caller can say 'incomplete'", () => {
    expect(seededJurisdictions("BEGIN; COMMIT;").size).toBe(0)
  })
})

/**
 * The pre-flight against a database in exactly the state production is in:
 * ubid_migration exists and records the three files WITHHELD, ubid_tax_policy
 * does not exist, and a live PH sales region does.
 */
const stubRunner = (overrides: Record<string, unknown[]> = {}): SqlRunner => ({
  raw: async (sql: string) => {
    for (const [pattern, rows] of Object.entries(overrides)) {
      if (sql.includes(pattern)) return { rows: rows as Record<string, unknown>[] }
    }
    if (/to_regclass\('public\.' \|\| /.test(sql)) {
      // Resolved by the binding, which this stub cannot see, so the caller
      // supplies relation presence through `overrides` instead.
      return { rows: [{ present: true }] }
    }
    if (/FROM ubid_migration/.test(sql)) {
      return {
        rows: [
          { filename: "2026-12-25-ubid-ph-vat.sql", state: "WITHHELD", note: "withheld on purpose" },
          { filename: "2026-12-25-ubid-tax-governance.sql", state: "WITHHELD", note: null },
          { filename: "2026-12-25-ubid-tax-governance-2.sql", state: "WITHHELD", note: null },
        ],
      }
    }
    if (/FROM region r/.test(sql)) {
      return {
        rows: [
          { id: "reg_ph", name: "Philippines", currency_code: "php", automatic_taxes: true },
        ],
      }
    }
    if (/FROM tax_region/.test(sql)) return { rows: [] }
    if (/FROM tax_rate/.test(sql)) return { rows: [] }
    if (/count\(\*\)::int AS n/.test(sql)) return { rows: [{ n: 7 }] }
    if (/FROM ubid_tax_policy/.test(sql)) return { rows: [] }
    if (/FROM cart_line_item|FROM order_line_item|FROM order_shipping_method/.test(sql)) {
      return { rows: [{ minor: 9999 }, { minor: 10000 }] }
    }
    return { rows: [] }
  },
})

describe("the pre-flight shows the outage before it is caused", () => {
  const phVat = read(PH_VAT_MIGRATION)

  it("names PH as a jurisdiction that would become governed, and that carts would fail", async () => {
    // ubid_tax_policy absent: the stub answers `present: true` for the generic
    // probe, so the policy table is reported present but carries no PH row —
    // which is the same verdict by a different route, and still an outage.
    const report = await preflight(stubRunner(), {
      phVatMigrationSql: phVat,
    })
    const ph = report.jurisdictions.find((j) => j.jurisdiction === "PH")
    expect(ph).toBeDefined()
    expect(ph?.carts_would_fail).toBe(true)
    expect(ph?.reason_code).toBe("TAX_POLICY_UNRULED")
    expect(ph?.live_sales_region?.name).toBe("Philippines")
    expect(report.verdict).toBe("OUTAGE_IF_APPLIED")
  })

  it("counts the blast radius rather than reporting an unread table as zero", async () => {
    const report = await preflight(stubRunner(), { phVatMigrationSql: phVat })
    const ph = report.jurisdictions.find((j) => j.jurisdiction === "PH")
    expect(ph?.open_carts).toBe(7)
    expect(ph?.orders).toBe(7)
  })

  it("says the jurisdiction list is INCOMPLETE when the migration cannot be read", async () => {
    const report = await preflight(stubRunner(), { phVatMigrationSql: "BEGIN; COMMIT;" })
    expect(report.blockers.join(" ")).toMatch(/INCOMPLETE, not empty/)
  })

  it("reports the precision exposure as NOT ASSESSED when no rate was supplied", async () => {
    const report = await preflight(stubRunner(), { phVatMigrationSql: phVat })
    expect(report.precision.assessed).toBe(false)
    expect(report.precision.unrepresentable).toBe(0)
    expect(report.precision.not_assessed_because).toMatch(/the rate is the owner's ruling/)
    expect(renderPreflight(report)).toContain("NOT ASSESSED")
  })

  it("refuses to answer the precision question from a rate with no pricing mode", async () => {
    const report = await preflight(stubRunner(), { phVatMigrationSql: phVat, rate_bps: 1200 })
    expect(report.precision.assessed).toBe(false)
    expect(report.precision.not_assessed_because).toMatch(/no pricing mode/)
  })

  it("counts the prices that would make the ledger throw, at a rate it was given", async () => {
    const report = await preflight(stubRunner(), {
      phVatMigrationSql: phVat,
      rate_bps: 1200,
      pricing_mode: "EXCLUSIVE",
    })
    expect(report.precision.assessed).toBe(true)
    // 9999 centavos at 12% is 1199.88 — a fractional centavo, which
    // ubid-ledger/money.ts refuses. 10000 at 12% is exactly 1200.
    expect(report.precision.sampled).toBeGreaterThan(0)
    expect(report.precision.unrepresentable).toBeGreaterThan(0)
    expect(report.blockers.join(" ")).toMatch(/MoneyPrecisionError/)
  })

  it("does not report NOT_CHECKED as a pass when the ledger table is absent", async () => {
    const noLedger: SqlRunner = {
      raw: async (sql: string) =>
        /to_regclass/.test(sql) ? { rows: [{ present: false }] } : { rows: [] },
    }
    const report = await preflight(noLedger, { phVatMigrationSql: phVat })
    expect(report.verdict).toBe("NOT_CHECKED")
    expect(report.not_checked_because).toMatch(/exactly as you would a failure/)
  })

  it("renders a report an operator can act on", async () => {
    const rendered = renderPreflight(
      await preflight(stubRunner(), { phVatMigrationSql: phVat })
    )
    expect(rendered).toContain("NOTHING WAS APPLIED")
    expect(rendered).toContain("Jurisdictions that would be governed")
    expect(rendered).toContain("VERDICT: OUTAGE_IF_APPLIED")
    expect(rendered).toContain("ops/tax/activate.ts apply")
  })
})

describe("the runbook is data, not schema — the guard stays green", () => {
  /**
   * ops/schema-guard/check.ts parses every file in ops/migrations and exits
   * non-zero on a statement nobody has accounted for. The two categories that
   * could hide real DDL — a DO block and an unrecognised shape — must be
   * acknowledged by digest in ubid-schema-guard/declared.ts, which this lane
   * does not touch.
   *
   * So the runbook is written as psql meta-commands, transaction control and
   * DATA statements only: it declares no table, no index, no trigger and no
   * function of its own. That is not an accident of style. The schema comes
   * from the three migrations it splices; the runbook only rules, and a runbook
   * that quietly created an object would both break the guard and mean the
   * activation was doing something a reviewer had not read.
   */
  const expectations = buildExpectations([
    { name: ACTIVATION_MIGRATION, sql: read(ACTIVATION_MIGRATION) },
  ])
  const finding = expectations.find((e) => e.migration === ACTIVATION_MIGRATION)

  it("declares no schema object", () => {
    expect(finding?.requirements ?? []).toHaveLength(0)
  })

  it("leaves no statement that would need an acknowledgement", () => {
    const needsAck = (finding?.uncovered ?? []).filter(
      (s) => s.category === "CONDITIONAL_BLOCK" || s.category === "UNRECOGNISED"
    )
    expect(needsAck.map((s) => s.excerpt)).toEqual([])
  })
})
