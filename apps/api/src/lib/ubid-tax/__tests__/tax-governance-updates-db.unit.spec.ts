/**
 * The three UPDATEs that part one let through.
 *
 * NOT RUN BY THE AUTHOR — written, not executed. The supervisor runs it.
 * Creates and drops its own database, exactly as the sibling governance spec
 * does. No migration is applied to anything but that scratch database.
 *
 * 2026-12-25-ubid-tax-governance.sql claims there is no committed state in
 * which an ACTIVE policy points at a rate that does not charge what was ruled.
 * Three Admin API calls falsified it, and each is one test below:
 *
 *   1. clear `is_default` on the ACTIVE rate — upstream never applies a
 *      non-default rate that carries no rules, so the policy reads ACTIVE at
 *      12% while every invoice shows nothing;
 *   2. move the ACTIVE rate to a region uBid does not govern — the old trigger
 *      bailed at its managed-region early return before comparing regions;
 *   3. clear `metadata.ubid_managed` on the governed region — which, because
 *      governance was keyed on that marker alone, disabled every other rule in
 *      part one at once.
 *
 * The rate below is a TEST FIXTURE. Nothing is ruled for production: the
 * migrations still seed every PH scope UNRULED and create no tax_rate.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { assertCartTaxGoverned, cartTaxSubject, loadPolicy } from "../index"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const PH_VAT = path.join(MIGRATIONS, "2026-12-25-ubid-ph-vat.sql")
const GOVERNANCE = path.join(MIGRATIONS, "2026-12-25-ubid-tax-governance.sql")
const GOVERNANCE_2 = path.join(
  MIGRATIONS,
  "2026-12-25-ubid-tax-governance-2.sql"
)
const DB = `ubid_taxgov2_test_${Date.now()}`
let client: Client

/** Test fixture only. Not a ruling, not a default, not read by the library. */
const FIXTURE_RATE_PERCENT = 12
const FIXTURE_RATE_BPS = 1200

const PH_REGION = "txreg_ubid_ph"
const PH_RATE = "txrate_ph_std"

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
    const res = await client.query(
      text,
      names.map((n) => binds[n])
    )
    return { rows: res.rows as Record<string, unknown>[] }
  },
}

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

const apply = async (file: string) =>
  client.query(fs.readFileSync(file, "utf8"))

const ruleStandardPolicy = async (pricingMode = "EXCLUSIVE") => {
  await client.query(
    `UPDATE ubid_tax_policy
        SET rate_bps = $1, pricing_mode = $2, statutory_taxpayer = 'MARKETPLACE',
            registration_state = 'VAT_REGISTERED', tin = '000-000-000-00000',
            ruling_ref = 'TEST-FIXTURE', ruled_by = 'unit-test',
            ruled_at = now(), state = 'RULED'
      WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`,
    [FIXTURE_RATE_BPS, pricingMode]
  )
}

const activate = async (ratePercent: number = FIXTURE_RATE_PERCENT) => {
  await client.query("BEGIN")
  try {
    await client.query(
      `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
       VALUES ($1, $2, 'PH_VAT', 'Philippine VAT', true, $3)`,
      [PH_RATE, ratePercent, PH_REGION]
    )
    await client.query(
      `UPDATE ubid_tax_policy SET state = 'ACTIVE', medusa_tax_rate_id = $1
        WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`,
      [PH_RATE]
    )
    await client.query("COMMIT")
  } catch (err) {
    await client.query("ROLLBACK")
    throw err
  }
}

const phCart = (unitPrice: string, quantity = 1) => ({
  id: "cart_test",
  currency_code: "php",
  shipping_address: { country_code: "ph", province: null },
  items: [{ unit_price: unitPrice, quantity }],
  shipping_methods: [],
})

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
  await client.query("ROLLBACK").catch(() => undefined)
  await client.query(
    `DROP TABLE IF EXISTS tax_rate, tax_region, tax_provider, ubid_tax_policy CASCADE`
  )
  await client.query(UPSTREAM_TAX_SCHEMA)
  await apply(PH_VAT)
  await apply(GOVERNANCE)
  await apply(GOVERNANCE_2)
})

describe("hole 1 — is_default cannot be cleared under an ACTIVE policy", () => {
  it("refuses the one Admin toggle that silences a live rate", async () => {
    await ruleStandardPolicy()
    await activate()
    await expect(
      client.query(`UPDATE tax_rate SET is_default = false WHERE id = $1`, [
        PH_RATE,
      ])
    ).rejects.toThrow(/is_default/)
  })

  it("names the consequence rather than just the rule", async () => {
    await ruleStandardPolicy()
    await activate()
    await expect(
      client.query(`UPDATE tax_rate SET is_default = false WHERE id = $1`, [
        PH_RATE,
      ])
    ).rejects.toThrow(/applied to nothing|no VAT at all/)
  })

  it("allows it once the policy is suspended and the rate staged out together", async () => {
    // Clearing is_default alone is still refused even with the policy
    // suspended, because a LIVE rate on a governed region is a charge whatever
    // its flags say — part one's rule, and this is the release it permits:
    // suspend the ruling and stage the rate out in one transaction.
    await ruleStandardPolicy()
    await activate()

    await client.query("BEGIN")
    await client.query(
      `UPDATE ubid_tax_policy SET state = 'SUSPENDED'
        WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`
    )
    await client.query(
      `UPDATE tax_rate SET is_default = false, deleted_at = now() WHERE id = $1`,
      [PH_RATE]
    )
    await client.query("COMMIT")

    const policy = await loadPolicy(knex, "PH", "STANDARD")
    expect(policy?.state).toBe("SUSPENDED")
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM tax_rate WHERE deleted_at IS NULL`
    )
    expect(rows[0].n).toBe(0)
  })

  it("refuses clearing is_default even with the policy suspended, while the rate is live", async () => {
    await ruleStandardPolicy()
    await activate()

    await client.query("BEGIN")
    await client.query(
      `UPDATE ubid_tax_policy SET state = 'SUSPENDED'
        WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`
    )
    await client.query(`UPDATE tax_rate SET is_default = false WHERE id = $1`, [
      PH_RATE,
    ])
    await expect(client.query("COMMIT")).rejects.toThrow(
      /no ACTIVE ubid_tax_policy naming it/
    )
    await client.query("ROLLBACK").catch(() => undefined)
  })

  it("leaves is_default on an ungoverned region's rate alone", async () => {
    await client.query(
      `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
       VALUES ('txrate_gb', 20, 'VAT', 'UK VAT', true, 'txreg_seed_gb')`
    )
    await client.query(
      `UPDATE tax_rate SET is_default = false WHERE id = 'txrate_gb'`
    )
    const { rows } = await client.query(
      `SELECT is_default FROM tax_rate WHERE id = 'txrate_gb'`
    )
    expect(rows[0].is_default).toBe(false)
  })
})

describe("hole 2 — the ACTIVE rate cannot be moved out of the policy's region", () => {
  it("refuses a move to a region uBid does not govern", async () => {
    await ruleStandardPolicy()
    await activate()
    await expect(
      client.query(
        `UPDATE tax_rate SET tax_region_id = 'txreg_seed_gb' WHERE id = $1`,
        [PH_RATE]
      )
    ).rejects.toThrow(/cannot be moved to tax region/)
  })

  it("still allows a move to a province beneath the policy's own region", async () => {
    // The positive path through ubid_tax_region_is_within, which nothing
    // exercised before: a province rate under the governed country is in
    // scope, so moving the rate there is not an escape.
    await ruleStandardPolicy()
    await activate()
    await client.query(
      `INSERT INTO tax_region (id, country_code, province_code, parent_id)
       VALUES ('txreg_ph_prov', 'ph', 'ph-00', $1)`,
      [PH_REGION]
    )
    await client.query(
      `UPDATE tax_rate SET tax_region_id = 'txreg_ph_prov' WHERE id = $1`,
      [PH_RATE]
    )
    const { rows } = await client.query(
      `SELECT tax_region_id FROM tax_rate WHERE id = $1`,
      [PH_RATE]
    )
    expect(rows[0].tax_region_id).toBe("txreg_ph_prov")
  })

  it("refuses a drifted rate on the row itself, not only at activation", async () => {
    // Trigger one's drift branch, with the triggers ENABLED — the sibling spec
    // only ever reached the application-side drift check, by disabling them.
    await ruleStandardPolicy()
    await activate()
    await expect(
      client.query(`UPDATE tax_rate SET rate = 10 WHERE id = $1`, [PH_RATE])
    ).rejects.toThrow(/must say the same thing/)
  })

  it("refuses setting the ACTIVE rate to NULL", async () => {
    await ruleStandardPolicy()
    await activate()
    await expect(
      client.query(`UPDATE tax_rate SET rate = NULL WHERE id = $1`, [PH_RATE])
    ).rejects.toThrow(/NULL rate/)
  })
})

describe("hole 3 — a governed region cannot be quietly un-governed", () => {
  it("refuses clearing the ubid_managed marker while a policy names the region", async () => {
    await expect(
      client.query(`UPDATE tax_region SET metadata = '{}' WHERE id = $1`, [
        PH_REGION,
      ])
    ).rejects.toThrow(/ubid_managed marker cannot be cleared/)
  })

  it("refuses it just as firmly with metadata set to NULL", async () => {
    await expect(
      client.query(`UPDATE tax_region SET metadata = NULL WHERE id = $1`, [
        PH_REGION,
      ])
    ).rejects.toThrow(/ubid_managed marker cannot be cleared/)
  })

  it("refuses it while the policy is ACTIVE too, not only while UNRULED", async () => {
    await ruleStandardPolicy()
    await activate()
    await expect(
      client.query(
        `UPDATE tax_region SET metadata = jsonb_build_object('ubid_managed', false)
          WHERE id = $1`,
        [PH_REGION]
      )
    ).rejects.toThrow(/ubid_managed marker cannot be cleared/)
  })

  it("keeps the region governed even if the marker is cleared past the trigger", async () => {
    // The second lock: governance is now keyed on the ruling record, which is
    // what apps/api/src/lib/ubid-tax already keyed it on. Clearing the marker
    // no longer turns trigger one into a no-op, so an admin still cannot add a
    // rate with no ruling behind it.
    await client.query(
      `ALTER TABLE tax_region DISABLE TRIGGER ubid_tax_region_needed_by_policy_trg`
    )
    await client.query(`UPDATE tax_region SET metadata = '{}' WHERE id = $1`, [
      PH_REGION,
    ])
    await client.query(
      `ALTER TABLE tax_region ENABLE TRIGGER ubid_tax_region_needed_by_policy_trg`
    )

    await expect(
      client.query(
        `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
         VALUES ('txrate_ph_sneak', 0, 'ZERO', 'Zero', true, $1)`,
        [PH_REGION]
      )
    ).rejects.toThrow(/no ACTIVE ubid_tax_policy naming it/)
  })

  it("leaves a region no policy names free to change its metadata", async () => {
    await client.query(
      `UPDATE tax_region
          SET metadata = jsonb_build_object('ubid_managed', true)
        WHERE id = 'txreg_seed_gb'`
    )
    await client.query(
      `UPDATE tax_region SET metadata = '{}' WHERE id = 'txreg_seed_gb'`
    )
    const { rows } = await client.query(
      `SELECT metadata FROM tax_region WHERE id = 'txreg_seed_gb'`
    )
    expect(rows[0].metadata).toEqual({})
  })

  it("releases the region when the policy rows that name it are deleted", async () => {
    // The deliberate act with a name, as opposed to an accidental metadata edit.
    await client.query(`DELETE FROM ubid_tax_policy WHERE jurisdiction = 'PH'`)
    await client.query(`UPDATE tax_region SET metadata = '{}' WHERE id = $1`, [
      PH_REGION,
    ])
    await client.query(
      `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
       VALUES ('txrate_ph_free', 0, 'ZERO', 'Zero', true, $1)`,
      [PH_REGION]
    )
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM tax_rate WHERE deleted_at IS NULL`
    )
    expect(rows[0].n).toBe(1)
  })
})

describe("POSITIVE CONTROL — part two did not break part one", () => {
  it("still accepts the activation transaction and still charges", async () => {
    await ruleStandardPolicy()
    await activate()

    const policy = await loadPolicy(knex, "PH", "STANDARD")
    expect(policy?.state).toBe("ACTIVE")
    await expect(
      assertCartTaxGoverned(knex, cartTaxSubject(phCart("100.00")))
    ).resolves.toBeUndefined()
  })

  it("still refuses a rate on the governed region with no ruling behind it", async () => {
    await expect(
      client.query(
        `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
         VALUES ($1, $2, 'PH_VAT', 'Philippine VAT', true, $3)`,
        [PH_RATE, FIXTURE_RATE_PERCENT, PH_REGION]
      )
    ).rejects.toThrow(/no ACTIVE ubid_tax_policy naming it/)
  })

  it("still refuses an activation whose rate disagrees with the ruled bps", async () => {
    await ruleStandardPolicy()
    await expect(activate(10)).rejects.toThrow(/must say the same thing/)
  })

  it("still lets the European regions be configured freely", async () => {
    await client.query(
      `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
       VALUES ('txrate_gb', 20, 'VAT', 'UK VAT', true, 'txreg_seed_gb')`
    )
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM tax_rate WHERE deleted_at IS NULL`
    )
    expect(rows[0].n).toBe(1)
  })

  it("still refuses to let the managed region vanish under an ACTIVE policy", async () => {
    await ruleStandardPolicy()
    await activate()
    await expect(
      client.query(`UPDATE tax_region SET deleted_at = now() WHERE id = $1`, [
        PH_REGION,
      ])
    ).rejects.toThrow(/cannot be removed/)
  })
})
