/**
 * Does the ruling actually govern the charge?
 *
 * 2026-12-25-ubid-ph-vat.sql recorded the rulings and left them unruled, but
 * nothing read the record: upstream @medusajs/tax reads `tax_rate` and only
 * `tax_rate`, so `state` described a decision without gating one. These tests
 * are about the coupling added by 2026-12-25-ubid-tax-governance.sql and
 * ../cart.ts, and they are written as refusals: each one asserts that a shape
 * which would have charged — or silently charged nothing — is now impossible.
 *
 * The rate below is a TEST FIXTURE. Nothing is ruled for production: the
 * migration still seeds every PH scope UNRULED and creates no tax_rate.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import {
  assertCartTaxGoverned,
  cartTaxSubject,
  CartTaxRefused,
  loadPolicy,
  quoteVat,
  TaxConfigurationDrift,
  TaxNotRepresentable,
  TaxPolicyUnruled,
  TaxRegionMissing,
} from "../index"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const PH_VAT = path.join(MIGRATIONS, "2026-12-25-ubid-ph-vat.sql")
const GOVERNANCE = path.join(MIGRATIONS, "2026-12-25-ubid-tax-governance.sql")
const DB = `ubid_taxgov_test_${Date.now()}`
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

/**
 * The three upstream tax tables as the live database has them, including the
 * two constraints the earlier fixture omitted
 * (CK_tax_region_provider_top_level and the country uniqueness index), because
 * the governance triggers are attached to these tables and a fixture that is
 * laxer than production would let a test pass on a shape production refuses.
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

/** Fill in every ruling, leaving the policy RULED and not yet charging. */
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

/**
 * The only activation the DDL permits: the rate row and the ACTIVE row in one
 * transaction, checked together at COMMIT.
 */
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
  // A statement that raises inside an explicit transaction leaves the session
  // aborted, and several tests here deliberately provoke one at COMMIT.
  await client.query("ROLLBACK").catch(() => undefined)
  await client.query(
    `DROP TABLE IF EXISTS tax_rate, tax_region, tax_provider, ubid_tax_policy CASCADE`
  )
  await client.query(UPSTREAM_TAX_SCHEMA)
  await apply(PH_VAT)
  await apply(GOVERNANCE)
})

describe("a rate on a governed region is not chargeable without an ACTIVE ruling", () => {
  it("refuses a live rate on the uBid-managed PH region while the policy is UNRULED", async () => {
    await expect(
      client.query(
        `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
         VALUES ($1, $2, 'PH_VAT', 'Philippine VAT', true, $3)`,
        [PH_RATE, FIXTURE_RATE_PERCENT, PH_REGION]
      )
    ).rejects.toThrow(/no ACTIVE ubid_tax_policy naming it/)
  })

  it("refuses it just as firmly once every ruling is made but not activated", async () => {
    await ruleStandardPolicy()
    await expect(
      client.query(
        `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
         VALUES ($1, $2, 'PH_VAT', 'Philippine VAT', true, $3)`,
        [PH_RATE, FIXTURE_RATE_PERCENT, PH_REGION]
      )
    ).rejects.toThrow(/no ACTIVE ubid_tax_policy naming it/)
  })

  it("leaves an ungoverned region alone — the European rates are not affected", async () => {
    await client.query(
      `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
       VALUES ('txrate_gb', 20, 'VAT', 'UK VAT', true, 'txreg_seed_gb')`
    )
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM tax_rate WHERE deleted_at IS NULL`
    )
    expect(rows[0].n).toBe(1)
  })

  it("governs a province rate beneath the managed country too", async () => {
    await client.query(
      `INSERT INTO tax_region (id, country_code, province_code, parent_id)
       VALUES ('txreg_ph_prov', 'ph', 'ph-00', $1)`,
      [PH_REGION]
    )
    await expect(
      client.query(
        `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
         VALUES ('txrate_ph_prov', 8, 'PROV', 'Province', true, 'txreg_ph_prov')`
      )
    ).rejects.toThrow(/no ACTIVE ubid_tax_policy naming it/)
  })

  it("refuses a live managed rate whose rate is NULL, which the provider reads as 0%", async () => {
    await ruleStandardPolicy()
    await expect(
      client.query(
        `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
         VALUES ($1, NULL, 'PH_VAT', 'Philippine VAT', true, $2)`,
        [PH_RATE, PH_REGION]
      )
    ).rejects.toThrow(/NULL rate/)
  })

  it("accepts the rate and the activation together, in one transaction", async () => {
    await ruleStandardPolicy()
    await activate()

    const policy = await loadPolicy(knex, "PH", "STANDARD")
    expect(policy?.state).toBe("ACTIVE")
    expect(policy?.medusa_tax_rate_id).toBe(PH_RATE)

    const { rows } = await client.query(
      `SELECT rate FROM tax_rate WHERE id = $1 AND deleted_at IS NULL`,
      [PH_RATE]
    )
    expect(Number(rows[0].rate)).toBe(FIXTURE_RATE_PERCENT)
  })

  it("refuses an activation whose rate disagrees with the ruled basis points", async () => {
    await ruleStandardPolicy()
    await expect(activate(10)).rejects.toThrow(/must say the same thing/)
  })

  it("refuses a rate that is not a whole number of basis points", async () => {
    await ruleStandardPolicy()
    await expect(activate(12.005)).rejects.toThrow(
      /not a whole number of basis points/
    )
  })
})

describe("ACTIVE cannot point at a rate that is missing or soft-deleted", () => {
  it("refuses an ACTIVE policy naming a rate id that was never a rate", async () => {
    await ruleStandardPolicy()
    await expect(
      client.query(
        `UPDATE ubid_tax_policy SET state = 'ACTIVE', medusa_tax_rate_id = 'nope'
          WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`
      )
    ).rejects.toThrow(/ubid_tp_rate_fk/)
  })

  it("refuses an ACTIVE policy naming a rate that exists but is soft-deleted", async () => {
    await ruleStandardPolicy()
    await client.query(
      `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id, deleted_at)
       VALUES ($1, $2, 'PH_VAT', 'Philippine VAT', false, $3, now())`,
      [PH_RATE, FIXTURE_RATE_PERCENT, PH_REGION]
    )
    await expect(
      client.query(
        `UPDATE ubid_tax_policy SET state = 'ACTIVE', medusa_tax_rate_id = $1
          WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`,
        [PH_RATE]
      )
    ).rejects.toThrow(/does not exist or is soft-deleted/)
  })

  it("will not let the rate behind an ACTIVE policy be soft-deleted out from under it", async () => {
    await ruleStandardPolicy()
    await activate()
    await expect(
      client.query(`UPDATE tax_rate SET deleted_at = now() WHERE id = $1`, [
        PH_RATE,
      ])
    ).rejects.toThrow(/cannot be soft-deleted/)
  })

  it("will not let that rate be deleted outright either", async () => {
    await ruleStandardPolicy()
    await activate()
    await expect(
      client.query(`DELETE FROM tax_rate WHERE id = $1`, [PH_RATE])
    ).rejects.toThrow(/ubid_tp_rate_fk|cannot be deleted/)
  })

  it("refuses an ACTIVE policy whose rate belongs to somebody else's region", async () => {
    await ruleStandardPolicy()
    await client.query(
      `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
       VALUES ('txrate_gb', 12, 'VAT', 'UK VAT', true, 'txreg_seed_gb')`
    )
    await expect(
      client.query(
        `UPDATE ubid_tax_policy SET state = 'ACTIVE', medusa_tax_rate_id = 'txrate_gb'
          WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`
      )
    ).rejects.toThrow(/nor to a province beneath it/)
  })

  it("refuses a blank rate id, which satisfied the NOT NULL test on its own", async () => {
    await ruleStandardPolicy()
    await expect(
      client.query(
        `UPDATE ubid_tax_policy SET state = 'ACTIVE', medusa_tax_rate_id = '   '
          WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`
      )
    ).rejects.toThrow(/ubid_tp_active_ids_are_substantive_ck|ubid_tp_rate_fk/)
  })

  it("will not let the managed region vanish under an ACTIVE policy", async () => {
    await ruleStandardPolicy()
    await activate()
    await expect(
      client.query(`UPDATE tax_region SET deleted_at = now() WHERE id = $1`, [
        PH_REGION,
      ])
    ).rejects.toThrow(/cannot be removed/)
  })

  it("releases both halves when the policy is suspended in the same transaction", async () => {
    await ruleStandardPolicy()
    await activate()

    await client.query("BEGIN")
    await client.query(
      `UPDATE ubid_tax_policy SET state = 'SUSPENDED'
        WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`
    )
    await client.query(`UPDATE tax_rate SET deleted_at = now() WHERE id = $1`, [
      PH_RATE,
    ])
    await client.query("COMMIT")

    const policy = await loadPolicy(knex, "PH", "STANDARD")
    expect(policy?.state).toBe("SUSPENDED")
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM tax_rate WHERE deleted_at IS NULL`
    )
    expect(rows[0].n).toBe(0)
  })
})

describe("the cart tax path refuses instead of computing zero", () => {
  it("refuses a PH cart while the policy is UNRULED, naming what is outstanding", async () => {
    await expect(
      assertCartTaxGoverned(knex, cartTaxSubject(phCart("100.00")))
    ).rejects.toThrow(TaxPolicyUnruled)
  })

  it("refuses a PH cart whose policy is RULED but has never been activated", async () => {
    await ruleStandardPolicy()
    await expect(
      assertCartTaxGoverned(knex, cartTaxSubject(phCart("100.00")))
    ).rejects.toThrow(CartTaxRefused)
    await expect(
      assertCartTaxGoverned(knex, cartTaxSubject(phCart("100.00")))
    ).rejects.toThrow(/RULED/)
  })

  it("refuses a PH cart whose policy was suspended, so the suspension is not decorative", async () => {
    await ruleStandardPolicy()
    await activate()
    await client.query("BEGIN")
    await client.query(
      `UPDATE ubid_tax_policy SET state = 'SUSPENDED'
        WHERE jurisdiction = 'PH' AND scope = 'STANDARD'`
    )
    await client.query(`UPDATE tax_rate SET deleted_at = now() WHERE id = $1`, [
      PH_RATE,
    ])
    await client.query("COMMIT")

    await expect(
      assertCartTaxGoverned(knex, cartTaxSubject(phCart("100.00")))
    ).rejects.toThrow(TaxPolicyUnruled)
  })

  it("refuses a governed country that has no tax region at all", async () => {
    // Upstream's first silent-zero path: tax-module-service.js returns [] for
    // an address whose country has no region, before a rate is consulted.
    await client.query(
      `INSERT INTO ubid_tax_policy (jurisdiction, scope, state)
       VALUES ('SG', 'STANDARD', 'UNRULED')`
    )
    const subject = cartTaxSubject({
      ...phCart("100.00"),
      shipping_address: { country_code: "sg", province: null },
    })
    await expect(assertCartTaxGoverned(knex, subject)).rejects.toThrow(
      TaxPolicyUnruled
    )
  })

  it("still refuses a governed, fully ruled country whose region is missing", async () => {
    await client.query(
      `INSERT INTO ubid_tax_policy (jurisdiction, scope, state, rate_bps,
         pricing_mode, statutory_taxpayer, registration_state, tin, ruling_ref,
         ruled_by, ruled_at, medusa_tax_region_id)
       VALUES ('SG', 'STANDARD', 'RULED', $1, 'EXCLUSIVE', 'MARKETPLACE',
               'VAT_REGISTERED', '1', 'x', 'x', now(), NULL)`,
      [FIXTURE_RATE_BPS]
    )
    const subject = cartTaxSubject({
      ...phCart("100.00"),
      shipping_address: { country_code: "sg", province: null },
    })
    await expect(assertCartTaxGoverned(knex, subject)).rejects.toThrow(
      CartTaxRefused
    )
  })

  it("lets an ungoverned country through untouched", async () => {
    const subject = cartTaxSubject({
      ...phCart("99.99"),
      currency_code: "eur",
      shipping_address: { country_code: "gb", province: null },
    })
    await expect(assertCartTaxGoverned(knex, subject)).resolves.toBeUndefined()
  })

  it("does nothing on a database that carries no ruling record", async () => {
    await client.query(`DROP TABLE ubid_tax_policy CASCADE`)
    await expect(
      assertCartTaxGoverned(knex, cartTaxSubject(phCart("100.00")))
    ).resolves.toBeUndefined()
  })

  it("does nothing for a cart that has no shipping country yet", async () => {
    const subject = cartTaxSubject({
      ...phCart("100.00"),
      shipping_address: null,
    })
    expect(subject.address.country_code).toBe("")
    await expect(assertCartTaxGoverned(knex, subject)).resolves.toBeUndefined()
  })

  it("refuses when upstream would apply a different rate than the one ruled", async () => {
    await ruleStandardPolicy()
    await activate()
    // A province rate outranks the country rate upstream, so an ACTIVE policy
    // naming the country rate no longer describes what the buyer is charged.
    await client.query("BEGIN")
    await client.query(
      `INSERT INTO tax_region (id, country_code, province_code, parent_id)
       VALUES ('txreg_ph_prov', 'ph', 'ph-00', $1)`,
      [PH_REGION]
    )
    await client.query(
      `INSERT INTO tax_rate (id, rate, code, name, is_default, tax_region_id)
       VALUES ('txrate_ph_prov', 0, 'PROV', 'Province', true, 'txreg_ph_prov')`
    )
    await client.query(
      `UPDATE ubid_tax_policy
          SET state = 'ACTIVE', rate_bps = 0, pricing_mode = 'EXCLUSIVE',
              statutory_taxpayer = 'MARKETPLACE', registration_state = 'VAT_REGISTERED',
              tin = '1', ruling_ref = 'x', ruled_by = 'x', ruled_at = now(),
              medusa_tax_rate_id = 'txrate_ph_prov'
        WHERE jurisdiction = 'PH' AND scope = 'ZERO_RATED'`
    )
    await client.query("COMMIT")

    const subject = cartTaxSubject({
      ...phCart("100.00"),
      shipping_address: { country_code: "ph", province: "ph-00" },
    })
    await expect(assertCartTaxGoverned(knex, subject)).rejects.toThrow(
      CartTaxRefused
    )
    await expect(assertCartTaxGoverned(knex, subject)).rejects.toThrow(
      /rate upstream will apply/
    )
  })

  it("refuses a drifted rate even when the policy and the rate id agree", async () => {
    await ruleStandardPolicy()
    await activate()
    // Reached only by disabling the DDL coupling, which is exactly what makes
    // the application-side drift check worth keeping: the two guards are
    // independent, and neither is the other's excuse.
    await client.query(
      `ALTER TABLE tax_rate DISABLE TRIGGER ubid_tax_rate_needs_active_policy_trg`
    )
    await client.query(`UPDATE tax_rate SET rate = 10 WHERE id = $1`, [PH_RATE])

    await expect(
      assertCartTaxGoverned(knex, cartTaxSubject(phCart("100.00")))
    ).rejects.toThrow(TaxConfigurationDrift)
  })
})

describe("POSITIVE CONTROL — a fully ruled, materialised ACTIVE policy charges", () => {
  beforeEach(async () => {
    await ruleStandardPolicy()
    await activate()
  })

  it("passes the cart guard and quotes ₱100.00 as exactly 1200 centavos of VAT", async () => {
    await expect(
      assertCartTaxGoverned(knex, cartTaxSubject(phCart("100.00")))
    ).resolves.toBeUndefined()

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
      rate_bps: FIXTURE_RATE_BPS,
      pricing_mode: "EXCLUSIVE",
      currency_code: "php",
    })
    expect(quote.upstream_rate?.id).toBe(PH_RATE)
    expect(quote.policy.state).toBe("ACTIVE")
  })

  it("passes a multi-line cart whose every line is exact in centavos", async () => {
    const subject = cartTaxSubject({
      id: "cart_test",
      currency_code: "php",
      shipping_address: { country_code: "ph", province: null },
      items: [
        { unit_price: "100.00", quantity: 3 },
        { unit_price: "25.00", quantity: 1 },
      ],
      shipping_methods: [{ amount: "150.00" }],
    })
    expect(subject.taxable_amounts_minor).toEqual([30_000, 2_500, 15_000])
    await expect(assertCartTaxGoverned(knex, subject)).resolves.toBeUndefined()
  })

  it("still refuses the ₱99.99 line the frozen ledger cannot represent", async () => {
    // 99.99 at 12% is 11.9988, and ubid-ledger/money.ts refuses a fractional
    // centavo. Refusing at the cart is the same refusal the ledger already
    // makes, arriving before the buyer has paid rather than after.
    await expect(
      assertCartTaxGoverned(knex, cartTaxSubject(phCart("99.99")))
    ).rejects.toThrow(TaxNotRepresentable)
  })
})

describe("reading a cart", () => {
  it("reads the taxable base as unit_price × quantity, in minor units", () => {
    const subject = cartTaxSubject(phCart("13890.80", 2))
    expect(subject.taxable_amounts_minor).toEqual([2_778_160])
    expect(subject.currency_code).toBe("php")
    expect(subject.address).toEqual({ country_code: "ph", province_code: null })
  })

  it("skips a line it cannot parse rather than failing the whole guard", () => {
    const subject = cartTaxSubject({
      id: "cart_test",
      currency_code: "php",
      shipping_address: { country_code: "ph", province: "PH-00" },
      items: [
        { unit_price: null, quantity: 1 },
        { unit_price: "abc", quantity: 1 },
        { unit_price: "10.00", quantity: 0 },
        { unit_price: "10.00", quantity: 2 },
      ],
      shipping_methods: [{ amount: null }],
    })
    expect(subject.taxable_amounts_minor).toEqual([2_000])
    expect(subject.address.province_code).toBe("PH-00")
  })

  it("reads nothing out of a cart that is not an object", () => {
    const subject = cartTaxSubject(null)
    expect(subject).toEqual({
      cart_id: null,
      currency_code: null,
      address: { country_code: "", province_code: null },
      taxable_amounts_minor: [],
    })
  })

  it("skips every amount when the currency is one the ledger does not know", () => {
    const subject = cartTaxSubject({
      ...phCart("100.00"),
      currency_code: "jpy",
    })
    expect(subject.taxable_amounts_minor).toEqual([])
  })
})

describe("the region the migration creates is the one that is governed", () => {
  it("marks it ubid_managed, which is what the triggers key on", async () => {
    const { rows } = await client.query(
      `SELECT metadata ->> 'ubid_managed' AS managed FROM tax_region WHERE id = $1`,
      [PH_REGION]
    )
    expect(rows[0].managed).toBe("true")
  })

  it("refuses a governed jurisdiction's cart before any region lookup happens", async () => {
    await client.query(`UPDATE tax_region SET deleted_at = now() WHERE id = $1`, [
      PH_REGION,
    ])
    await ruleStandardPolicy()
    await expect(
      assertCartTaxGoverned(knex, cartTaxSubject(phCart("100.00")))
    ).rejects.toThrow(CartTaxRefused)
  })

  it("reaches TaxRegionMissing for a governed, in-force jurisdiction with no region", async () => {
    // Constructed by disabling the DDL coupling, because the DDL is what makes
    // this unreachable — the resolver's refusal is the second line of defence.
    await ruleStandardPolicy()
    await activate()
    await client.query(
      `ALTER TABLE tax_region DISABLE TRIGGER ubid_tax_region_needed_by_policy_trg`
    )
    await client.query(`UPDATE tax_region SET deleted_at = now() WHERE id = $1`, [
      PH_REGION,
    ])
    await expect(
      assertCartTaxGoverned(knex, cartTaxSubject(phCart("100.00")))
    ).rejects.toThrow(TaxRegionMissing)
  })
})
