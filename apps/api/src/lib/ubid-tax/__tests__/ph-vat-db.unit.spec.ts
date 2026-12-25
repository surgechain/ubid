/**
 * PH VAT against a real database, with the migration applied by hand.
 *
 * The questions this file answers are the ones the audit raised: does a PH
 * address actually resolve to a rate once one exists, does a region WITHOUT a
 * rate refuse instead of quietly charging nothing, is the rounding a decision
 * someone made rather than a float artefact, and does a correctly configured
 * region produce the exact integer centavo figure expected.
 *
 * The rate used below is a TEST FIXTURE and nothing else. No rate is ruled for
 * production: the migration seeds every PH scope UNRULED and the library
 * refuses until an owner fills one in. These tests pick a number so the
 * arithmetic can be checked, in the same way a shipping test picks a weight.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import {
  activationBlockers,
  assertBreakdownCloses,
  assertLedgerRepresentable,
  assertRuled,
  commissionBaseMinor,
  computeVat,
  divRound,
  isExactInMinorUnits,
  listPolicies,
  loadPolicy,
  outstandingRulings,
  quoteVat,
  rateToBps,
  resolveDefaultRate,
  resolveTaxRegion,
  TaxConfigurationDrift,
  TaxNotRepresentable,
  TaxPolicyMissing,
  TaxPolicyUnruled,
  TaxRateMissing,
  TaxRateUnusable,
  TaxRegionMissing,
  vatInGross,
  vatOnNet,
  VatArithmeticError,
} from "../index"
import type { RuledTaxPolicy } from "../types"
import { MoneyPrecisionError, toMinor } from "../../ubid-ledger/money"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const MIGRATION = path.join(MIGRATIONS, "2026-12-25-ubid-ph-vat.sql")
const DB = `ubid_phvat_test_${Date.now()}`
let client: Client

/** Test fixture only. Not a ruling, not a default, not read by the library. */
const FIXTURE_RATE_PERCENT = 12
const FIXTURE_RATE_BPS = 1200

const conn = (database: string) =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })

const knex = {
  raw: async (sql: string, binds: Record<string, unknown> = {}) => {
    const names: string[] = []
    const text = sql.replace(/(?<!:):(\w+)/g, (_m, name) => {
      names.push(name)
      return `$${names.length}`
    })
    const res = await client.query(text, names.map((n) => binds[n]))
    return { rows: res.rows as Record<string, unknown>[] }
  },
}

/**
 * The three upstream tax tables, in the shape the live database has them
 * (verified against \d tax_region and \d tax_rate on the dev database). No
 * ops/ migration creates these — Medusa owns them — so the columns and the
 * indexes the migration and the resolver actually touch are declared here, and
 * nothing else.
 */
const UPSTREAM_TAX_SCHEMA = `
  CREATE TABLE tax_provider (
    id text PRIMARY KEY, is_enabled boolean NOT NULL DEFAULT true,
    deleted_at timestamptz
  );
  CREATE TABLE tax_region (
    id text PRIMARY KEY,
    provider_id text REFERENCES tax_provider(id) ON DELETE SET NULL,
    country_code text NOT NULL,
    province_code text,
    parent_id text REFERENCES tax_region(id) ON DELETE CASCADE,
    metadata jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    created_by text,
    deleted_at timestamptz,
    CONSTRAINT "CK_tax_region_country_top_level"
      CHECK (parent_id IS NULL OR province_code IS NOT NULL)
  );
  CREATE UNIQUE INDEX "IDX_tax_region_unique_country_nullable_province"
    ON tax_region (country_code) WHERE province_code IS NULL AND deleted_at IS NULL;
  CREATE TABLE tax_rate (
    id text PRIMARY KEY, rate real, code text NOT NULL, name text NOT NULL,
    is_default boolean NOT NULL DEFAULT false,
    is_combinable boolean NOT NULL DEFAULT false,
    tax_region_id text NOT NULL REFERENCES tax_region(id) ON DELETE CASCADE,
    deleted_at timestamptz
  );
  CREATE UNIQUE INDEX "IDX_single_default_region"
    ON tax_rate (tax_region_id) WHERE is_default = true AND deleted_at IS NULL;
  INSERT INTO tax_provider (id) VALUES ('tp_system');
`

const applyMigration = () =>
  client.query(fs.readFileSync(MIGRATION, "utf8"))

/** Fill in every ruling, so the positive control has something to control. */
const ruleStandardPolicy = async (rateBps: number) => {
  await client.query(
    `UPDATE ubid_tax_policy
        SET rate_bps = $1, pricing_mode = $2, statutory_taxpayer = 'MARKETPLACE',
            registration_state = 'VAT_REGISTERED', tin = '000-000-000-00000',
            ruling_ref = 'TEST-FIXTURE', ruled_by = 'unit-test',
            ruled_at = now(), state = 'RULED'
      WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`,
    [rateBps, "EXCLUSIVE"]
  )
}

const insertPhRate = async (ratePercent: number | null) => {
  const { rows } = await client.query(
    `SELECT id FROM tax_region WHERE country_code = 'ph' AND province_code IS NULL`
  )
  await client.query(
    `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
     VALUES ('txrate_ph_std', $1, 'PH_VAT', 'Philippine VAT', true, $2)`,
    [ratePercent, rows[0].id]
  )
  return String(rows[0].id)
}

beforeAll(async () => {
  const a = conn("postgres")
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()
  client = conn(DB)
  await client.connect()
}, 60000)

afterAll(async () => {
  if (client) await client.end()
  const a = conn("postgres")
  await a.connect()
  await a.query(`DROP DATABASE IF EXISTS "${DB}"`)
  await a.end()
}, 60000)

beforeEach(async () => {
  await client.query(`
    DROP TABLE IF EXISTS tax_rate, tax_region, tax_provider, ubid_tax_policy CASCADE;
  `)
  await client.query(UPSTREAM_TAX_SCHEMA)
  await applyMigration()
})

describe("the migration", () => {
  it("creates exactly one PH tax region and three unruled scopes, and is safe to re-run", async () => {
    await applyMigration()
    await applyMigration()

    const regions = await client.query(
      `SELECT id, provider_id, created_by FROM tax_region WHERE country_code = 'ph'`
    )
    expect(regions.rows).toHaveLength(1)
    expect(regions.rows[0].provider_id).toBe("tp_system")

    const policies = await listPolicies(knex, "PH")
    expect(policies.map((p) => p.scope)).toEqual(["EXEMPT", "STANDARD", "ZERO_RATED"])
    expect(policies.every((p) => p.state === "UNRULED")).toBe(true)
    expect(policies.every((p) => p.rate_bps === null)).toBe(true)
    // The geography is known even while the tax is not.
    expect(policies.every((p) => p.medusa_tax_region_id === regions.rows[0].id)).toBe(true)
  })

  it("creates no tax rate at all — a rate is an unruled decision", async () => {
    const rates = await client.query(`SELECT * FROM tax_rate`)
    expect(rates.rows).toHaveLength(0)
  })

  it("never resets a ruling that has already been made", async () => {
    await ruleStandardPolicy(FIXTURE_RATE_BPS)
    await applyMigration()
    const policy = await loadPolicy(knex, "PH", "STANDARD")
    expect(policy?.state).toBe("RULED")
    expect(policy?.rate_bps).toBe(FIXTURE_RATE_BPS)
  })

  it("skips the upstream insert where no Medusa schema exists", async () => {
    const scratch = `${DB}_bare`
    const a = conn("postgres")
    await a.connect()
    await a.query(`CREATE DATABASE "${scratch}"`)
    await a.end()
    const bare = conn(scratch)
    await bare.connect()
    try {
      await bare.query(fs.readFileSync(MIGRATION, "utf8"))
      const { rows } = await bare.query(
        `SELECT count(*)::int AS n FROM ubid_tax_policy WHERE jurisdiction = 'PH'`
      )
      expect(rows[0].n).toBe(3)
    } finally {
      await bare.end()
      const b = conn("postgres")
      await b.connect()
      await b.query(`DROP DATABASE IF EXISTS "${scratch}"`)
      await b.end()
    }
  }, 60000)
})

describe("the DDL refuses a half-made ruling", () => {
  it("will not let an UNRULED policy carry a rate", async () => {
    await expect(
      client.query(
        `UPDATE ubid_tax_policy SET rate_bps = 1200
          WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`
      )
    ).rejects.toThrow(/ubid_tp_unruled_is_empty_ck/)
  })

  it("will not let a policy reach RULED with a decision still outstanding", async () => {
    await expect(
      client.query(
        `UPDATE ubid_tax_policy
            SET state = 'RULED', rate_bps = 1200, pricing_mode = 'EXCLUSIVE'
          WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`
      )
    ).rejects.toThrow(/ubid_tp_ruled_is_complete_ck/)
  })

  it("will not let a policy reach ACTIVE without a real upstream rate behind it", async () => {
    await ruleStandardPolicy(FIXTURE_RATE_BPS)
    await expect(
      client.query(
        `UPDATE ubid_tax_policy SET state = 'ACTIVE'
          WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`
      )
    ).rejects.toThrow(/ubid_tp_active_is_materialised_ck/)
  })

  it("will not accept an out-of-range rate", async () => {
    await expect(
      client.query(
        `UPDATE ubid_tax_policy
            SET state = 'RULED', rate_bps = -100, pricing_mode = 'EXCLUSIVE',
                statutory_taxpayer = 'SELLER', registration_state = 'VAT_REGISTERED',
                tin = '1', ruling_ref = 'x', ruled_by = 'x', ruled_at = now()
          WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`
      )
    ).rejects.toThrow(/ubid_tp_rate_range_ck/)
  })
})

describe("refusing rather than charging zero", () => {
  it("an unruled policy refuses, naming every outstanding decision", async () => {
    const policy = await loadPolicy(knex, "PH", "STANDARD")
    expect(policy).not.toBeNull()
    const outstanding = outstandingRulings(policy!)
    expect(outstanding).toEqual(
      expect.arrayContaining([
        "rate (basis points)",
        "pricing mode (VAT-inclusive or VAT-exclusive display)",
        "statutory taxpayer (marketplace or seller)",
        "VAT registration status",
        "TIN",
      ])
    )
    expect(() => assertRuled(policy, "PH", "STANDARD")).toThrow(TaxPolicyUnruled)
  })

  it("a SUSPENDED policy refuses even though every field is filled in", async () => {
    // Nothing is outstanding here — the owner decided every question and then
    // withdrew the policy. Honouring it anyway would make the withdrawal
    // decorative, so the state itself has to be the refusal.
    await ruleStandardPolicy(FIXTURE_RATE_BPS)
    await client.query(
      `UPDATE ubid_tax_policy SET state = 'SUSPENDED'
        WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`
    )
    const policy = await loadPolicy(knex, "PH", "STANDARD")
    expect(policy?.state).toBe("SUSPENDED")
    expect(outstandingRulings(policy!)).toEqual([])
    expect(() => assertRuled(policy, "PH", "STANDARD")).toThrow(TaxPolicyUnruled)
    expect(() => assertRuled(policy, "PH", "STANDARD")).toThrow(/state is SUSPENDED/)
  })

  it("a jurisdiction with no policy row at all refuses", async () => {
    await expect(
      quoteVat(knex, {
        address: { country_code: "ph" },
        amount_minor: 10_000,
        currency_code: "php",
        jurisdiction: "ID",
        rounding: "HALF_UP",
      })
    ).rejects.toThrow(TaxPolicyMissing)
  })

  it("a PH REGION WITH NO RATE refuses — it does not default to zero tax", async () => {
    // This is the live state the migration leaves behind, and the exact shape
    // upstream resolves to an empty tax-line list with no error.
    const region = await resolveTaxRegion(knex, { country_code: "ph" })
    expect(region.country_region_id).toBeTruthy()

    await expect(
      resolveDefaultRate(knex, { country_code: "ph" })
    ).rejects.toThrow(TaxRateMissing)

    await ruleStandardPolicy(FIXTURE_RATE_BPS)
    await expect(
      quoteVat(knex, {
        address: { country_code: "ph" },
        amount_minor: 10_000,
        currency_code: "php",
        jurisdiction: "PH",
        rounding: "HALF_UP",
      })
    ).rejects.toThrow(TaxRateMissing)
  })

  it("a country with no tax region at all refuses", async () => {
    // Before this migration, 'ph' itself was this case: the seven regions
    // present were de, dk, es, fr, gb, it and se.
    await expect(
      resolveTaxRegion(knex, { country_code: "sg" })
    ).rejects.toThrow(TaxRegionMissing)
  })

  it("a rate row whose rate is NULL refuses, because the provider reads it as 0%", async () => {
    await insertPhRate(null)
    await expect(
      resolveDefaultRate(knex, { country_code: "ph" })
    ).rejects.toThrow(TaxRateUnusable)
  })

  it("refuses when the ruled rate and the upstream rate disagree", async () => {
    await ruleStandardPolicy(FIXTURE_RATE_BPS)
    await insertPhRate(10)
    await expect(
      quoteVat(knex, {
        address: { country_code: "ph" },
        amount_minor: 10_000,
        currency_code: "php",
        jurisdiction: "PH",
        rounding: "HALF_UP",
      })
    ).rejects.toThrow(TaxConfigurationDrift)
  })
})

describe("POSITIVE CONTROL — a correctly configured region computes the expected centavos", () => {
  beforeEach(async () => {
    await ruleStandardPolicy(FIXTURE_RATE_BPS)
    const regionId = await insertPhRate(FIXTURE_RATE_PERCENT)
    await client.query(
      `UPDATE ubid_tax_policy
          SET state = 'ACTIVE', medusa_tax_rate_id = 'txrate_ph_std',
              medusa_tax_region_id = $1
        WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`,
      [regionId]
    )
  })

  it("quotes ₱100.00 exclusive as ₱12.00 VAT on ₱112.00 gross, to the centavo", async () => {
    const quote = await quoteVat(knex, {
      address: { country_code: "ph" },
      amount_minor: 10_000,
      currency_code: "php",
      jurisdiction: "PH",
      rounding: "HALF_UP",
    })

    expect(quote.breakdown).toMatchObject({
      net_minor: 10_000,
      vat_minor: 1_200,
      gross_minor: 11_200,
      rate_bps: 1_200,
      pricing_mode: "EXCLUSIVE",
      rounding: "HALF_UP",
      currency_code: "php",
    })
    expect(quote.upstream_rate?.id).toBe("txrate_ph_std")
    expect(quote.policy.state).toBe("ACTIVE")
    // Every figure is a whole number of minor units, not a rounded float.
    expect(Number.isSafeInteger(quote.breakdown.vat_minor)).toBe(true)
  })

  it("quotes the same sale inclusive as ₱12.00 inside ₱112.00", async () => {
    await client.query(
      `UPDATE ubid_tax_policy SET pricing_mode = 'INCLUSIVE'
        WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`
    )
    const quote = await quoteVat(knex, {
      address: { country_code: "ph" },
      amount_minor: 11_200,
      currency_code: "php",
      jurisdiction: "PH",
      rounding: "HALF_UP",
    })
    expect(quote.breakdown).toMatchObject({
      net_minor: 10_000,
      vat_minor: 1_200,
      gross_minor: 11_200,
      pricing_mode: "INCLUSIVE",
    })
  })

  it("prefers a province rate over the country rate, as upstream does", async () => {
    const { rows } = await client.query(
      `SELECT id FROM tax_region WHERE country_code = 'ph' AND province_code IS NULL`
    )
    await client.query(
      `INSERT INTO tax_region (id, country_code, province_code, parent_id)
       VALUES ('txreg_ph_prov', 'ph', 'ph-00', $1)`,
      [rows[0].id]
    )
    await client.query(
      `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
       VALUES ('txrate_ph_prov', 8, 'PH_VAT_PROV', 'Province', true, 'txreg_ph_prov')`
    )
    const resolved = await resolveDefaultRate(knex, {
      country_code: "ph",
      province_code: "ph-00",
    })
    expect(resolved.rate.id).toBe("txrate_ph_prov")
    expect(rateToBps(resolved.rate.rate as number)).toBe(800)
  })
})

describe("rounding is explicit", () => {
  it("decides the exact tie by the mode it was given, not by a float", () => {
    // 2.5 minor units: HALF_UP goes to 3, HALF_EVEN to the even 2.
    expect(divRound(25, 10, "HALF_UP")).toBe(3)
    expect(divRound(25, 10, "HALF_EVEN")).toBe(2)
    // 1.5 minor units: both go to 2, because 2 is the even neighbour.
    expect(divRound(15, 10, "HALF_UP")).toBe(2)
    expect(divRound(15, 10, "HALF_EVEN")).toBe(2)
    // Below the tie, neither rounds up.
    expect(divRound(24, 10, "HALF_UP")).toBe(2)
    expect(divRound(26, 10, "HALF_EVEN")).toBe(3)
  })

  it("rounds a credit note symmetrically about zero", () => {
    expect(divRound(-25, 10, "HALF_UP")).toBe(-3)
    expect(divRound(-25, 10, "HALF_EVEN")).toBe(-2)
  })

  it("carries the tie through to a real VAT amount", () => {
    // ₱1.00 at 0.5% is exactly half a centavo.
    expect(vatOnNet(100, 50, "php", "HALF_UP").vat_minor).toBe(1)
    expect(vatOnNet(100, 50, "php", "HALF_EVEN").vat_minor).toBe(0)
  })

  it("refuses a rate that is not a whole number of basis points", () => {
    expect(() => rateToBps(12.005)).toThrow(TaxRateUnusable)
    expect(() => rateToBps(12.5)).not.toThrow()
  })

  it("refuses a non-integer amount rather than rounding it in", () => {
    expect(() => vatOnNet(100.5, 1200, "php", "HALF_UP")).toThrow(VatArithmeticError)
    expect(() => vatOnNet(100, 10_001, "php", "HALF_UP")).toThrow(VatArithmeticError)
  })

  it("always closes: net + vat === gross, remainder or not", () => {
    for (let gross = 1; gross <= 2_000; gross++) {
      const b = assertBreakdownCloses(vatInGross(gross, 1_200, "php", "HALF_UP"))
      expect(b.net_minor + b.vat_minor).toBe(b.gross_minor)
    }
    for (let net = 1; net <= 2_000; net++) {
      const b = assertBreakdownCloses(vatOnNet(net, 1_200, "php", "HALF_UP"))
      expect(b.net_minor + b.vat_minor).toBe(b.gross_minor)
    }
  })
})

describe("the frozen money core", () => {
  it("names the prices whose upstream VAT the ledger will refuse", () => {
    // ₱100.00 at 12% exclusive is exactly ₱12.00 — the ledger accepts it.
    expect(isExactInMinorUnits(10_000, 1_200, "EXCLUSIVE")).toBe(true)
    expect(() => assertLedgerRepresentable(10_000, 1_200, "EXCLUSIVE")).not.toThrow()

    // ₱99.99 at 12% is ₱11.9988 — four decimals in a two-decimal currency.
    expect(isExactInMinorUnits(9_999, 1_200, "EXCLUSIVE")).toBe(false)
    expect(() => assertLedgerRepresentable(9_999, 1_200, "EXCLUSIVE")).toThrow(
      TaxNotRepresentable
    )

    // And the frozen ledger does in fact refuse that very figure. This asserts
    // the real coupling rather than a description of it; money.ts is imported
    // read-only and nothing in this lane modifies it.
    expect(() => toMinor("11.9988", "php")).toThrow(MoneyPrecisionError)
    expect(toMinor("12.00", "php")).toBe(1_200)
  })

  it("shows inclusive pricing breaking both ledger terms, not just the tax one", () => {
    // Inclusive ₱100.00 at 12%: upstream subtotal is 89.285714…, tax 10.714285…
    expect(isExactInMinorUnits(10_000, 1_200, "INCLUSIVE")).toBe(false)
    expect(() => toMinor("89.285714285714285714", "php")).toThrow(MoneyPrecisionError)
  })

  it("reports what the frozen commission base becomes under each pricing mode", () => {
    const exclusive = vatOnNet(10_000, 1_200, "php", "HALF_UP")
    const inclusive = vatInGross(11_200, 1_200, "php", "HALF_UP")

    // Exclusive: commission bases on item.subtotal, which is the net ₱100.00.
    expect(commissionBaseMinor(exclusive, false)).toBe(10_000)
    // Inclusive on the same ₱112.00 sale: the base is still the net ₱100.00,
    // because upstream divides the gross by (1 + rate) before commission sees
    // it. The shop that was charging ₱112.00 with no rate configured was
    // paying commission on the full ₱112.00.
    expect(commissionBaseMinor(inclusive, false)).toBe(10_000)
    // include_tax on the commission rate returns the base to the gross.
    expect(commissionBaseMinor(inclusive, true)).toBe(11_200)
  })

  it("blocks activation when the ruled configuration contradicts itself", async () => {
    await ruleStandardPolicy(FIXTURE_RATE_BPS)
    const policy = assertRuled(
      await loadPolicy(knex, "PH", "STANDARD"),
      "PH",
      "STANDARD"
    ) as RuledTaxPolicy

    expect(activationBlockers(policy, [10_000, 20_000])).toEqual([])

    const unrepresentable = activationBlockers(policy, [9_999, 10_000])
    expect(unrepresentable.join(" ")).toMatch(/sub-centavo VAT amount/)

    const notRegistered: RuledTaxPolicy = {
      ...policy,
      registration_state: "NOT_REGISTERED",
    }
    expect(activationBlockers(notRegistered, [10_000]).join(" ")).toMatch(
      /NOT_REGISTERED/
    )
  })
})

describe("zero-rated and exempt scopes exist but decide nothing", () => {
  it("keeps them unruled and refuses to compute for them", async () => {
    for (const scope of ["ZERO_RATED", "EXEMPT"] as const) {
      const policy = await loadPolicy(knex, "PH", scope)
      expect(policy?.state).toBe("UNRULED")
      expect(policy?.rate_bps).toBeNull()
      expect(() => assertRuled(policy, "PH", scope)).toThrow(TaxPolicyUnruled)
    }
  })

  it("computes nothing for a zero rate but still closes", () => {
    const b = assertBreakdownCloses(computeVat(10_000, 0, "EXCLUSIVE", "php", "HALF_UP"))
    expect(b).toMatchObject({ net_minor: 10_000, vat_minor: 0, gross_minor: 10_000 })
    expect(() => assertLedgerRepresentable(10_000, 0, "EXCLUSIVE")).not.toThrow()
  })
})
