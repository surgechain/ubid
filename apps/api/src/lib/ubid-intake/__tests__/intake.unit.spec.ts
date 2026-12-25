/**
 * F-30 / F-31 intake.
 *
 * The assertions that matter are the ones proving the intake cannot invent a
 * measurement or an address, and cannot half-apply a file.
 */

import { Client } from "pg"
import {
  parseCsv,
  readMeasurements,
  readOrigins,
  applyMeasurements,
} from "../apply"
import { validateMeasurementRow, MEASUREMENT_COLUMNS } from "../measurements"
import { validateOriginRow } from "../origins"
import { IntakeRefused } from "../errors"

const H = "seller_id,variant_id,weight_grams,length_mm,width_mm,height_mm,package_type"

describe("F-30 · a measurement is supplied or refused, never invented", () => {
  it("🔑 refuses a missing weight rather than defaulting one", () => {
    const { row, refusals } = validateMeasurementRow(2, {
      seller_id: "s1", variant_id: "v1", weight_grams: "",
      length_mm: "100", width_mm: "100", height_mm: "100", package_type: "BOX",
    })
    expect(row).toBeUndefined()
    expect(refusals).toHaveLength(1)
    expect(refusals[0].column).toBe("weight_grams")
    expect(refusals[0].message).toMatch(/will not guess/)
  })

  it("🔑 refuses zero — a parcel weighing nothing is a missing measurement, not a light one", () => {
    const { row, refusals } = validateMeasurementRow(2, {
      seller_id: "s1", variant_id: "v1", weight_grams: "0",
      length_mm: "100", width_mm: "100", height_mm: "100", package_type: "",
    })
    expect(row).toBeUndefined()
    expect(refusals[0].message).toMatch(/greater than zero/)
  })

  it("distinguishes 'not a number' from 'zero' — the owner fixes them differently", () => {
    const a = validateMeasurementRow(2, {
      seller_id: "s", variant_id: "v", weight_grams: "1.5",
      length_mm: "1", width_mm: "1", height_mm: "1", package_type: "",
    })
    expect(a.refusals[0].message).toMatch(/whole number/)
  })

  it("reports EVERY problem in a row, not just the first", () => {
    const { refusals } = validateMeasurementRow(7, {
      seller_id: "", variant_id: "", weight_grams: "0",
      length_mm: "x", width_mm: "", height_mm: "-2", package_type: "CRATE",
    })
    expect(refusals.length).toBeGreaterThanOrEqual(6)
    expect(refusals.every((r) => r.row === 7)).toBe(true)
  })

  it("blank package_type means BOX; an unknown one is refused", () => {
    expect(
      validateMeasurementRow(2, {
        seller_id: "s", variant_id: "v", weight_grams: "1",
        length_mm: "1", width_mm: "1", height_mm: "1", package_type: "",
      }).row?.package_type
    ).toBe("BOX")
    expect(
      validateMeasurementRow(2, {
        seller_id: "s", variant_id: "v", weight_grams: "1",
        length_mm: "1", width_mm: "1", height_mm: "1", package_type: "CRATE",
      }).refusals[0].column
    ).toBe("package_type")
  })

  it("🔑 a renamed column is refused, never silently dropped", () => {
    expect(() =>
      parseCsv("seller_id,variant_id,weight\ns,v,1", MEASUREMENT_COLUMNS)
    ).toThrow(/unrecognised column\(s\): weight/)
  })

  it("row numbers match what the owner sees in a spreadsheet", () => {
    let err: unknown
    try {
      readMeasurements(`${H}\ns1,v1,1,1,1,1,BOX\ns2,v2,0,1,1,1,BOX`)
    } catch (e) { err = e }
    expect(err).toBeInstanceOf(IntakeRefused)
    expect((err as IntakeRefused).refusals[0].row).toBe(3)
  })
})

describe("F-31 · an origin address is supplied or refused, never invented", () => {
  const ok = {
    seller_id: "s1", address_1: "12 Rizal St", address_2: "Brgy San Jose",
    city: "Dasmariñas", province: "PH-CAV", postal_code: "4114",
    country_code: "PH", phone: "+63 917 123 4567", company: "Acme PH",
    first_name: "", last_name: "",
  }

  it("accepts a well-formed row and resolves the ISO code to its province name", () => {
    const { row, refusals } = validateOriginRow(2, { ...ok })
    expect(refusals).toEqual([])
    expect(row?.province_code).toBe("PH-CAV")
    expect(row?.province_name).toBe("Cavite")
    expect(row?.phone).toBe("+639171234567")
    expect(row?.country_code).toBe("ph")
  })

  it("🔑 refuses a province NAME — the intake takes the ISO code", () => {
    const { refusals } = validateOriginRow(2, { ...ok, province: "Cavite" })
    expect(refusals[0].column).toBe("province")
    expect(refusals[0].message).toMatch(/ISO 3166-2:PH/)
  })

  it("accepts Metro Manila as PH-00", () => {
    const { row, refusals } = validateOriginRow(2, { ...ok, province: "PH-00" })
    expect(refusals).toEqual([])
    expect(row?.province_name).toBeTruthy()
  })

  it("refuses a non-PH country — this intake creates Philippine origins only", () => {
    const { refusals } = validateOriginRow(2, { ...ok, country_code: "de" })
    expect(refusals.some((r) => r.column === "country_code")).toBe(true)
  })

  it("refuses a phone a carrier would reject", () => {
    for (const phone of ["09171234567", "+1 555 0100", ""]) {
      expect(
        validateOriginRow(2, { ...ok, phone }).refusals.some((r) => r.column === "phone")
      ).toBe(true)
    }
  })

  it("refuses a postal code that is not 4 digits", () => {
    expect(
      validateOriginRow(2, { ...ok, postal_code: "411" }).refusals.some(
        (r) => r.column === "postal_code")
    ).toBe(true)
  })

  it("🔑 refuses a row with no pickup contact at all", () => {
    const { refusals } = validateOriginRow(2, {
      ...ok, company: "", first_name: "", last_name: "",
    })
    expect(refusals.some((r) => r.message.match(/failed collection/))).toBe(true)
  })

  it("readOrigins accepts a whole file and refuses one with any bad row", () => {
    const head = "seller_id,address_1,city,province,postal_code,country_code,phone,company"
    expect(
      readOrigins(`${head}\ns1,12 Rizal St,Dasmariñas,PH-CAV,4114,ph,+639171234567,Acme`)
    ).toHaveLength(1)
    let err: unknown
    try {
      readOrigins(
        `${head}\ns1,12 Rizal St,Dasmariñas,PH-CAV,4114,ph,+639171234567,Acme` +
        `\ns2,9 Mabini St,Cebu City,Cebu,6000,ph,+639171234568,Beta`
      )
    } catch (e) { err = e }
    expect(err).toBeInstanceOf(IntakeRefused)
    expect((err as IntakeRefused).refusals[0].column).toBe("province")
    expect((err as IntakeRefused).refusals[0].row).toBe(3)
  })

  it("a first and last name is a valid contact without a company", () => {
    const { refusals } = validateOriginRow(2, {
      ...ok, company: "", first_name: "Ana", last_name: "Cruz",
    })
    expect(refusals).toEqual([])
  })
})

describe("🔑 all-or-nothing, against a real database", () => {
  let c: Client
  let sql: (t: string, b?: Record<string, unknown>) => Promise<any[]>

  beforeAll(async () => {
    c = new Client({
      host: process.env.DB_HOST ?? "127.0.0.1",
      port: Number(process.env.DB_PORT ?? 5432),
      user: process.env.DB_USERNAME ?? "mercur",
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME ?? "mercur",
    })
    await c.connect()
    await c.query("CREATE SCHEMA IF NOT EXISTS intake_t")
    await c.query("SET search_path TO intake_t, public")
    await c.query(`
      DROP TABLE IF EXISTS intake_t.offer, intake_t.ubid_variant_shipping;
      CREATE TABLE intake_t.offer (
        seller_id text, variant_id text, deleted_at timestamptz);
      CREATE TABLE intake_t.ubid_variant_shipping (
        seller_id text NOT NULL, variant_id text NOT NULL,
        weight_grams int CHECK (weight_grams IS NULL OR weight_grams > 0),
        length_mm int, width_mm int, height_mm int,
        package_type text NOT NULL DEFAULT 'BOX',
        shippable_state text NOT NULL DEFAULT 'INCOMPLETE',
        source text NOT NULL DEFAULT 'UNSET', source_ref text,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (seller_id, variant_id));
      INSERT INTO intake_t.offer VALUES ('s1','v1',NULL), ('s1','v2',NULL), ('s2','v1',NULL);`)
    sql = async (t, b) => {
      // named binds -> positional, so the production SQL is exercised verbatim
      const names: string[] = []
      const text = t.replace(/(?<!:):(\w+)/g, (_m: string, n: string) => {
        names.push(n)
        return `$${names.length}`
      })
      const r = await c.query(text, names.map((n) => (b ?? {})[n]))
      return r.rows
    }
  })

  afterAll(async () => {
    await c.query("DROP SCHEMA IF EXISTS intake_t CASCADE")
    await c.end()
  })

  beforeEach(async () => {
    await c.query("TRUNCATE intake_t.ubid_variant_shipping")
  })

  it("writes a valid file and marks the rows SHIPPABLE", async () => {
    const rows = readMeasurements(`${H}\ns1,v1,900,330,220,130,BOX\ns1,v2,400,200,150,80,POLYBAG`)
    const res = await applyMeasurements(sql, rows)
    expect(res.written).toBe(2)
    const out = await sql("SELECT * FROM ubid_variant_shipping ORDER BY variant_id")
    expect(out).toHaveLength(2)
    expect(out[0].shippable_state).toBe("SHIPPABLE")
    expect(out[0].source).toBe("IMPORT_CSV")
  })

  it("🔑 source is IMPORT_CSV and source_ref null — a file cannot claim a seller authored it", async () => {
    await applyMeasurements(sql, readMeasurements(`${H}\ns1,v1,900,330,220,130,BOX`))
    const [r] = await sql("SELECT source, source_ref FROM ubid_variant_shipping")
    expect(r.source).toBe("IMPORT_CSV")
    expect(r.source_ref).toBeNull()
  })

  it("🔑 ONE row for a variant the seller does not offer refuses the WHOLE file", async () => {
    const rows = readMeasurements(
      `${H}\ns1,v1,900,330,220,130,BOX\ns2,v2,400,200,150,80,BOX`)
    await expect(applyMeasurements(sql, rows)).rejects.toThrow(IntakeRefused)
    const out = await sql("SELECT count(*)::int AS n FROM ubid_variant_shipping")
    expect(out[0].n).toBe(0)        // nothing written, not just the bad row skipped
  })

  it("🔑 a mid-file database error rolls the whole import back", async () => {
    const rows = readMeasurements(`${H}\ns1,v1,900,330,220,130,BOX\ns1,v2,400,200,150,80,BOX`)
    let calls = 0
    const flaky = async (t: string, b?: Record<string, unknown>) => {
      if (t.startsWith("INSERT") && ++calls === 2) throw new Error("boom")
      return sql(t, b)
    }
    await expect(applyMeasurements(flaky, rows)).rejects.toThrow("boom")
    const out = await sql("SELECT count(*)::int AS n FROM ubid_variant_shipping")
    expect(out[0].n).toBe(0)
  })

  it("re-importing updates in place rather than duplicating", async () => {
    await applyMeasurements(sql, readMeasurements(`${H}\ns1,v1,900,330,220,130,BOX`))
    await applyMeasurements(sql, readMeasurements(`${H}\ns1,v1,950,330,220,130,BOX`))
    const out = await sql("SELECT weight_grams FROM ubid_variant_shipping")
    expect(out).toHaveLength(1)
    expect(out[0].weight_grams).toBe(950)
  })
})
