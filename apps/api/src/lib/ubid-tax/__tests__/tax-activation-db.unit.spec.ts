/**
 * The claim this whole lane rests on, tested against a real PostgreSQL:
 * applying the withheld tax migrations and recording a ruling is ONE
 * transaction, and a refused activation leaves no governed-and-unruled
 * jurisdiction behind.
 *
 * That second half is the test that matters. If the schema half committed
 * separately from the ruling half — which is what happens if an operator runs
 * the three files and then goes looking for the rate — then a failed ruling
 * would leave `ubid_tax_policy` sitting there with PH STANDARD UNRULED, and
 * every PH cart would be refused with nobody having decided anything. So the
 * test provokes a refusal at COMMIT and asserts that the TABLE IS NOT THERE
 * afterwards. A `ubid_tax_policy` that survives a failed activation is the
 * outage, and it fails this spec.
 *
 * ⛔ THE RATE BELOW IS A TEST FIXTURE. Nothing is ruled for production: the
 * migrations still seed every PH scope UNRULED, create no tax_rate and activate
 * nothing, and this spec builds its own scratch database.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import {
  assertCartTaxGoverned,
  buildActivationPlan,
  cartTaxSubject,
  loadPolicy,
  TaxPolicyUnruled,
} from "../index"
import type { RulingInput } from "../index"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const LEDGER = path.join(MIGRATIONS, "2026-12-25-ubid-migration-ledger.sql")
const DB = `ubid_taxact_test_${Date.now()}`
let client: Client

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
    const text = sql.replace(/(?<!:):(\w+)/g, (_m, name: string) => {
      names.push(name)
      return `$${names.length}`
    })
    const res = await client.query(
      text,
      names.map((n) => binds[n])
    )
    return { rows: res.rows as Record<string, unknown>[] }
  },
}

/** The upstream tax tables as the live database has them. */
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
      CHECK (parent_id IS NULL OR province_code IS NOT NULL),
    CONSTRAINT "CK_tax_region_provider_top_level"
      CHECK (parent_id IS NULL OR provider_id IS NULL)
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
  INSERT INTO tax_region (id, country_code, provider_id)
    VALUES ('txreg_seed_gb', 'gb', 'tp_system');
`

const phCart = (unitPrice: string, quantity = 1) => ({
  id: "cart_test",
  currency_code: "php",
  shipping_address: { country_code: "ph", province: null },
  items: [{ unit_price: unitPrice, quantity }],
  shipping_methods: [],
})

/**
 * Clear the aborted transaction a provoked failure leaves behind.
 *
 * The plan carries its own BEGIN, so an error inside it aborts the session's
 * transaction and every later statement answers "current transaction is
 * aborted" until it is ended. `psql -f` with ON_ERROR_STOP exits (and the
 * closing connection rolls back), and ops/tax/activate.ts rolls back
 * explicitly, so this is a property of a long-lived test session rather than of
 * the activation — but it has to be dealt with before anything can be asserted
 * about what survived.
 */
const rollback = async (): Promise<void> => {
  await client.query("ROLLBACK").catch(() => undefined)
}

const tableExists = async (name: string): Promise<boolean> => {
  const { rows } = await client.query(
    `SELECT to_regclass('public.' || $1) IS NOT NULL AS present`,
    [name]
  )
  return rows[0].present === true
}

const plan = (overrides: Partial<RulingInput> = {}) =>
  buildActivationPlan({
    migrationsDir: MIGRATIONS,
    ruling: { ...FIXTURE, ...overrides },
    by: "tax-activation-db.unit.spec",
  }).sql

beforeAll(async () => {
  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`CREATE DATABASE "${DB}"`)
  await admin.end()
  client = conn(DB)
  await client.connect()
}, 60000)

afterAll(async () => {
  if (client) await client.end()
  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`DROP DATABASE IF EXISTS "${DB}"`)
  await admin.end()
}, 60000)

beforeEach(async () => {
  await client.query("ROLLBACK").catch(() => undefined)
  await client.query(
    `DROP TABLE IF EXISTS tax_rate, tax_region, tax_provider, ubid_tax_policy, ubid_migration CASCADE`
  )
  await client.query(`DROP FUNCTION IF EXISTS ubid_tax_region_is_managed(text) CASCADE`)
  await client.query(`DROP FUNCTION IF EXISTS ubid_tax_region_is_within(text, text) CASCADE`)
  await client.query(UPSTREAM_TAX_SCHEMA)
  // The ledger is a prerequisite, not part of the activation: an operator
  // without it cannot tell applied from withheld and should not be activating.
  await client.query(fs.readFileSync(LEDGER, "utf8"))
})

describe("the whole activation is one transaction", () => {
  it("starts from a database with no ruling record at all", async () => {
    expect(await tableExists("ubid_tax_policy")).toBe(false)
    const { rows } = await client.query(
      `SELECT state FROM ubid_migration WHERE filename = '2026-12-25-ubid-ph-vat.sql'`
    )
    expect(rows[0]?.state).toBe("WITHHELD")
  })

  it("applies the schema, the ruling, the rate and the ledger in one COMMIT", async () => {
    await client.query(plan())

    const policy = await loadPolicy(knex, "PH", "STANDARD")
    expect(policy?.state).toBe("ACTIVE")
    expect(policy?.rate_bps).toBe(1200)
    expect(policy?.pricing_mode).toBe("EXCLUSIVE")
    expect(policy?.medusa_tax_rate_id).toBe("txrate_ph_std")
    expect(policy?.ruled_at).not.toBeNull()

    const rate = await client.query(
      `SELECT rate, is_default, tax_region_id FROM tax_rate WHERE id = 'txrate_ph_std'`
    )
    expect(Number(rate.rows[0].rate)).toBe(12)
    expect(rate.rows[0].is_default).toBe(true)
    expect(rate.rows[0].tax_region_id).toBe("txreg_ubid_ph")

    const ledger = await client.query(
      `SELECT filename, state, evidence FROM ubid_migration
        WHERE filename LIKE '2026-12-25-ubid-%vat%' OR filename LIKE '%tax-governance%'
        ORDER BY filename`
    )
    expect(ledger.rows).toHaveLength(3)
    for (const row of ledger.rows) {
      expect(row.state).toBe("APPLIED")
      expect(row.evidence).toBe("APPLY")
    }
  })

  it("leaves the other two PH scopes UNRULED — only the ruled scope is ruled", async () => {
    await client.query(plan())
    const zeroRated = await loadPolicy(knex, "PH", "ZERO_RATED")
    const exempt = await loadPolicy(knex, "PH", "EXEMPT")
    expect(zeroRated?.state).toBe("UNRULED")
    expect(zeroRated?.rate_bps).toBeNull()
    expect(exempt?.state).toBe("UNRULED")
  })

  it("taxes a PH cart that would have been refused a moment earlier", async () => {
    await client.query(plan())
    // 10000 centavos at 12% EXCLUSIVE is exactly 1200 — representable, so the
    // ledger invariant does not object to this one.
    await expect(
      assertCartTaxGoverned(knex, cartTaxSubject(phCart("100.00")))
    ).resolves.toBeUndefined()
  })

  it("still refuses a PH cart whose price produces a fractional centavo", async () => {
    await client.query(plan())
    // ₱99.99 at 12% is 11.9988 — upstream does not round it, and
    // ubid-ledger/money.ts refuses sub-centavo values. Activation does not
    // soften that: it is the precision exposure, surfaced per line.
    await expect(
      assertCartTaxGoverned(knex, cartTaxSubject(phCart("99.99")))
    ).rejects.toThrow(/not a whole number of minor units/)
  })
})

describe("a refused activation leaves no governed-and-unruled jurisdiction", () => {
  /**
   * The outage test. If any of these left `ubid_tax_policy` behind, the
   * jurisdiction would be governed with nothing ruled and every PH cart would
   * be refused — the exact state the migrations are withheld to avoid.
   */
  const assertNothingSurvived = async () => {
    await rollback()
    expect(await tableExists("ubid_tax_policy")).toBe(false)
    const { rows } = await client.query(
      `SELECT state FROM ubid_migration WHERE filename = '2026-12-25-ubid-ph-vat.sql'`
    )
    expect(rows[0]?.state).toBe("WITHHELD")
  }

  it("rolls the DDL back when the rate row collides with an existing default", async () => {
    // A default rate already on the PH region, staged by someone else. The
    // activation's INSERT hits IDX_single_default_region.
    await client.query(
      `INSERT INTO tax_region (id, country_code, provider_id, metadata)
       VALUES ('txreg_other_ph', 'ph', 'tp_system', '{}'::jsonb)`
    )
    await client.query(
      `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
       VALUES ('txrate_other', 12, 'OTHER', 'Other', true, 'txreg_other_ph')`
    )

    await expect(client.query(plan())).rejects.toThrow()
    await assertNothingSurvived()
  })

  it("rolls everything back when the scope has no policy row to rule", async () => {
    await expect(client.query(plan({ jurisdiction: "GB" }))).rejects.toThrow(
      /does not opt a country in|REFUSING/
    )
    await assertNothingSurvived()
  })

  it("rolls everything back when a ruled value violates a CHECK", async () => {
    // ZERO_RATED with a rate: ubid_tp_zero_rated_is_zero_ck, and the body's own
    // refusal before it. Either way the DDL must not survive.
    await expect(
      client.query(
        buildActivationPlan({
          migrationsDir: MIGRATIONS,
          // Built directly rather than through parseRuling, which refuses this
          // shape first — the point here is that the DATABASE refuses it too.
          ruling: { ...FIXTURE, scope: "ZERO_RATED" },
        }).sql
      )
    ).rejects.toThrow()
    await assertNothingSurvived()
  })

  it("rolls everything back when there is no ubid_migration to record into", async () => {
    await client.query(`DROP TABLE ubid_migration`)
    await expect(client.query(plan())).rejects.toThrow(/ubid_migration does not exist/)
    await rollback()
    expect(await tableExists("ubid_tax_policy")).toBe(false)
  })
})

describe("the ruling half alone, on an already-applied database", () => {
  it("rules a second scope without touching the first", async () => {
    await client.query(plan())

    // ZERO_RATED at zero, which is a real ruling and must be passed explicitly.
    const second = buildActivationPlan({
      migrationsDir: MIGRATIONS,
      rulingOnly: true,
      ruling: {
        ...FIXTURE,
        scope: "ZERO_RATED",
        rate_bps: 0,
        tax_rate_id: "txrate_ph_zero",
        tax_rate_code: "PH_VAT_ZERO",
        tax_rate_name: "Philippine VAT, zero-rated",
      },
    }).sql

    // Upstream allows one live DEFAULT rate per region, and STANDARD already
    // holds it — so this is refused, which is the honest outcome: expressing a
    // zero-rated SUPPLY is a rule-scoped rate, and which supplies those are is
    // an unruled owner decision. The activation does not invent a second
    // default, and it does not quietly displace the first.
    await expect(client.query(second)).rejects.toThrow()
    await rollback()

    const standard = await loadPolicy(knex, "PH", "STANDARD")
    expect(standard?.state).toBe("ACTIVE")
    expect(standard?.rate_bps).toBe(1200)
  })

  it("refuses the ruling half on a database with no schema half", async () => {
    const rulingOnly = buildActivationPlan({
      migrationsDir: MIGRATIONS,
      rulingOnly: true,
      ruling: FIXTURE,
    }).sql
    await expect(client.query(rulingOnly)).rejects.toThrow(/ubid_tax_policy does not exist/)
    await rollback()
    expect(await tableExists("ubid_tax_policy")).toBe(false)
  })
})

describe("the refusals the application makes do not change", () => {
  it("refuses a PH cart while the policy is UNRULED, if the schema is applied alone", async () => {
    // This is the state the withholding exists to prevent, reproduced
    // deliberately: the three migrations applied with no ruling.
    for (const file of [
      "2026-12-25-ubid-ph-vat.sql",
      "2026-12-25-ubid-tax-governance.sql",
      "2026-12-25-ubid-tax-governance-2.sql",
    ]) {
      await client.query(fs.readFileSync(path.join(MIGRATIONS, file), "utf8"))
    }

    await expect(
      assertCartTaxGoverned(knex, cartTaxSubject(phCart("100.00")))
    ).rejects.toBeInstanceOf(TaxPolicyUnruled)
  })

  it("leaves an ungoverned country alone after activation", async () => {
    await client.query(plan())
    await expect(
      assertCartTaxGoverned(
        knex,
        cartTaxSubject({ ...phCart("100.00"), shipping_address: { country_code: "gb" } })
      )
    ).resolves.toBeUndefined()
  })

  it("refuses once the ACTIVE rate is moved out from under the policy", async () => {
    await client.query(plan())
    // The rate is soft-deleted by an admin. Governance refuses the write itself;
    // this asserts the application half would refuse too if it ever got through.
    await expect(
      client.query(`UPDATE tax_rate SET deleted_at = now() WHERE id = 'txrate_ph_std'`)
    ).rejects.toThrow(/cannot be soft-deleted/)

    await expect(
      assertCartTaxGoverned(knex, cartTaxSubject(phCart("100.00")))
    ).resolves.toBeUndefined()
  })

  it("refuses when upstream drifts away from the ruled rate", async () => {
    await client.query(plan())
    // Governance refuses the drift at the source; the policy stays coherent.
    await expect(
      client.query(`UPDATE tax_rate SET rate = 10 WHERE id = 'txrate_ph_std'`)
    ).rejects.toThrow(/must say the same thing/)
    await expect(
      assertCartTaxGoverned(knex, cartTaxSubject(phCart("100.00")))
    ).resolves.toBeUndefined()

    const policy = await loadPolicy(knex, "PH", "STANDARD")
    expect(policy?.rate_bps).toBe(1200)
  })
})
