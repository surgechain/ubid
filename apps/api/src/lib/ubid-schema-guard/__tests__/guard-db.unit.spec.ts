/**
 * The guard against a real database — the only way to test a tool whose whole
 * job is to disagree with the schema in front of it.
 *
 * Each scenario builds a scratch database, applies a CHOSEN SUBSET of the real
 * migrations, and asks the guard what is missing. That is the inversion the
 * existing specs do not do: they apply every migration and then test the code,
 * so they can never notice a migration nobody ran.
 */

import { Client } from "pg"
import fs from "fs"
import os from "os"
import path from "path"

import {
  emptySnapshot,
  evaluate,
  expectationsFor,
  markMigration,
  readLedger,
  render,
  runGuard,
} from "../index"
import type { SqlRunner } from "../probe"
import type { GuardReport } from "../types"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")

const SHIPPING = "2026-09-04-ubid-shipping.sql"
const SELLER_SCOPE = "2026-12-25-ubid-variant-shipping-seller-scope.sql"
const PAYMENT_EVENT = "2026-09-04-ubid-payment-event.sql"
const PH_VAT = "2026-12-25-ubid-ph-vat.sql"
const LEDGER = "2026-12-25-ubid-migration-ledger.sql"

const SCOPE = [SHIPPING, SELLER_SCOPE, PAYMENT_EVENT, PH_VAT, LEDGER]

const conn = (database: string) =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })

const runnerFor = (client: Client): SqlRunner => ({
  query: (text, values) => client.query(text, values),
})

let fixtureDir = ""
const created: string[] = []

/** A directory holding copies of the real migrations this suite reasons about,
 *  so the guard is parsing the committed SQL and not a paraphrase of it. */
const makeFixtureDir = (files: string[], extra: Record<string, string> = {}): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ubid-guard-"))
  for (const name of files) {
    fs.copyFileSync(path.join(MIGRATIONS, name), path.join(dir, name))
  }
  for (const [name, sql] of Object.entries(extra)) {
    fs.writeFileSync(path.join(dir, name), sql)
  }
  return dir
}

/** A scratch database with exactly the listed migrations applied. */
const makeDatabase = async (apply: string[], dir = fixtureDir): Promise<Client> => {
  const name = `ubid_guard_test_${Date.now()}_${created.length}`
  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`CREATE DATABASE "${name}"`)
  await admin.end()
  created.push(name)

  const client = conn(name)
  await client.connect()
  for (const migration of apply) {
    await client.query(fs.readFileSync(path.join(dir, migration), "utf8"))
  }
  return client
}

const open: Client[] = []
const database = async (apply: string[], dir?: string): Promise<Client> => {
  const client = await makeDatabase(apply, dir)
  open.push(client)
  return client
}

const check = async (client: Client, options: Partial<{ strict: boolean; dir: string }> = {}) =>
  runGuard({
    migrationsDir: options.dir ?? fixtureDir,
    db: runnerFor(client),
    strict: options.strict ?? false,
  })

const statusOf = (report: GuardReport, migration: string) =>
  report.findings.find((f) => f.migration === migration)?.status

beforeAll(() => {
  fixtureDir = makeFixtureDir(SCOPE)
}, 60000)

afterAll(async () => {
  for (const client of open) {
    await client.end().catch(() => undefined)
  }
  const admin = conn("postgres")
  await admin.connect()
  for (const name of created) {
    await admin.query(`DROP DATABASE IF EXISTS "${name}"`)
  }
  await admin.end()
  if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true })
}, 120000)

describe("🔒 the incident the guard exists to catch", () => {
  it("🔑 reports the missing column and exits non-zero naming the migration to apply", async () => {
    // Exactly the state of dev on 2026-12-25: the shipping tables exist, the
    // seller-scope migration was never run, and five committed commits query
    // ubid_variant_shipping.seller_id.
    const client = await database([SHIPPING, LEDGER])
    const report = await check(client)

    expect(report.outcome).toBe("SCHEMA_BEHIND")
    expect(report.exitCode).toBe(1)
    expect(statusOf(report, SELLER_SCOPE)).toBe("PARTIAL")
    expect(statusOf(report, SHIPPING)).toBe("APPLIED")

    const absent = report.findings.find((f) => f.migration === SELLER_SCOPE)?.absent ?? []
    expect(
      absent.some((r) => r.kind === "column" && r.name === "seller_id")
    ).toBe(true)

    const text = render(report, "ops/migrations")
    expect(text).toContain(`ops/migrations/${SELLER_SCOPE}`)
    expect(text).toContain("column ubid_variant_shipping.seller_id")
    // The file that IS applied must not be in the list of things to apply.
    expect(text).not.toContain(`apply: ops/migrations/${SHIPPING}`)
  }, 60000)

  it("🔑 reports a wholly missing table, naming its migration and not another's", async () => {
    const client = await database([SHIPPING, SELLER_SCOPE, LEDGER])
    const report = await check(client)

    expect(report.exitCode).toBe(1)
    expect(statusOf(report, PAYMENT_EVENT)).toBe("MISSING")
    expect(render(report, "ops/migrations")).toContain(`apply: psql "$DATABASE_URL" -f ops/migrations/${PAYMENT_EVENT}`)
  }, 60000)

  it("contradicts a ledger that claims an unapplied migration was applied", async () => {
    const client = await database([SHIPPING, SELLER_SCOPE, PAYMENT_EVENT, LEDGER])
    // Drop the column back out from under the ledger: the schema is the
    // authority, the ledger is a claim about it.
    await client.query("ALTER TABLE ubid_variant_shipping DROP COLUMN seller_id CASCADE")

    const report = await check(client)
    const finding = report.findings.find((f) => f.migration === SELLER_SCOPE)
    expect(finding?.ledger?.state).toBe("APPLIED")
    expect(finding?.ledgerDisagrees).toBe(true)
    expect(report.exitCode).toBe(1)
    expect(render(report, "ops/migrations")).toContain("the ledger records this file as APPLIED")
  }, 60000)
})

describe("a fully-migrated database", () => {
  it("🔑 passes, and the pass is earned by comparing every declared object", async () => {
    const client = await database([SHIPPING, SELLER_SCOPE, PAYMENT_EVENT, LEDGER])
    const report = await check(client)

    expect(report.outcome).toBe("PASS")
    expect(report.exitCode).toBe(0)
    for (const migration of [SHIPPING, SELLER_SCOPE, PAYMENT_EVENT, LEDGER]) {
      expect(statusOf(report, migration)).toBe("APPLIED")
    }

    // A pass that compared nothing would be worthless. These two assertions are
    // what make it mean something.
    const declared = expectationsFor(fixtureDir).reduce(
      (n, e) => n + e.requirements.length,
      0
    )
    expect(report.totalRequirements).toBe(declared)
    expect(report.checkedRequirements).toBe(declared)
    expect(report.checkedRequirements).toBeGreaterThan(100)
  }, 60000)

  it("records the already-applied migrations without inventing an apply time", async () => {
    const client = await database([SHIPPING, SELLER_SCOPE, PAYMENT_EVENT, LEDGER])
    const ledger = await readLedger(runnerFor(client))
    expect(ledger.present).toBe(true)

    const shipping = ledger.rows.find((r) => r.filename === SHIPPING)
    expect(shipping?.state).toBe("APPLIED")
    expect(shipping?.evidence).toBe("BACKFILL_INFERRED")
    // Nothing recorded when it ran, so nothing is claimed about when it ran.
    expect(shipping?.appliedAt).toBeNull()

    const self = ledger.rows.find((r) => r.filename === LEDGER)
    expect(self?.evidence).toBe("APPLY")
    expect(self?.appliedAt).not.toBeNull()
  }, 60000)

  it("fails when an applied migration file has been edited since it ran", async () => {
    const dir = makeFixtureDir([SHIPPING, LEDGER])
    const client = await database([SHIPPING, LEDGER], dir)
    await markMigration(runnerFor(client), {
      filename: SHIPPING,
      state: "APPLIED",
      checksum: "0".repeat(64),
      by: "test",
      note: null,
    })

    const report = await check(client, { dir })
    expect(report.findings.find((f) => f.migration === SHIPPING)?.checksumChanged).toBe(true)
    expect(report.exitCode).toBe(1)
    fs.rmSync(dir, { recursive: true, force: true })
  }, 60000)
})

describe("🔑 a withheld migration is not a forgotten one", () => {
  it("reports the withheld migration as withheld and the forgotten one as missing, in one run", async () => {
    const client = await database([SHIPPING, SELLER_SCOPE, LEDGER])
    const report = await check(client)

    // Both are absent from the database. Only the ledger can tell them apart.
    expect(statusOf(report, PH_VAT)).toBe("WITHHELD")
    expect(statusOf(report, PAYMENT_EVENT)).toBe("MISSING")
    expect(report.exitCode).toBe(1)

    const text = render(report, "ops/migrations")
    expect(text).toContain("WITHHELD — absent by a recorded decision")
    expect(text).toContain("unmade owner rulings")
    // The withheld one is never presented as something to go and apply.
    expect(text).not.toContain(`apply: psql "$DATABASE_URL" -f ops/migrations/${PH_VAT}`)
  }, 60000)

  it("passes when the only absent migration is the withheld one", async () => {
    const client = await database([SHIPPING, SELLER_SCOPE, PAYMENT_EVENT, LEDGER])
    const report = await check(client)
    expect(statusOf(report, PH_VAT)).toBe("WITHHELD")
    expect(report.outcome).toBe("PASS")
  }, 60000)

  it("--strict refuses to pass a database with a withheld migration", async () => {
    const client = await database([SHIPPING, SELLER_SCOPE, PAYMENT_EVENT, LEDGER])
    const report = await check(client, { strict: true })
    expect(report.outcome).toBe("SCHEMA_BEHIND")
    expect(report.exitCode).toBe(1)
  }, 60000)

  it("🔑 the ledger, not the schema, is what makes the difference", async () => {
    const client = await database([SHIPPING, SELLER_SCOPE, LEDGER])
    expect(statusOf(await check(client), PAYMENT_EVENT)).toBe("MISSING")

    // Nothing about the database changes here. One recorded decision does.
    await markMigration(runnerFor(client), {
      filename: PAYMENT_EVENT,
      state: "WITHHELD",
      checksum: null,
      by: "test",
      note: "withheld for this test, to prove the ledger is the discriminator",
    })

    const after = await check(client)
    expect(statusOf(after, PAYMENT_EVENT)).toBe("WITHHELD")
    expect(after.outcome).toBe("PASS")
  }, 60000)

  it("refuses a withheld row with no reason, in the schema rather than in code", async () => {
    const client = await database([LEDGER])
    await expect(
      client.query(
        `INSERT INTO ubid_migration (filename, state, evidence, recorded_by)
         VALUES ('2026-12-25-ubid-nothing.sql', 'WITHHELD', 'WITHHELD_DECLARED', 'test')`
      )
    ).rejects.toThrow(/ubid_mig_withheld_reason_ck/)
  }, 60000)

  it("refuses a backfilled row carrying a fabricated apply time", async () => {
    const client = await database([LEDGER])
    await expect(
      client.query(
        `INSERT INTO ubid_migration (filename, state, applied_at, evidence, recorded_by)
         VALUES ('2026-12-25-ubid-nothing.sql', 'APPLIED', now(), 'BACKFILL_INFERRED', 'test')`
      )
    ).rejects.toThrow(/ubid_mig_applied_ts_ck/)
  }, 60000)
})

describe("🔑 positive control — the guard must not pass what it has not checked", () => {
  it("reports NOT CHECKED when the probe never ran, however clean the ledger looks", () => {
    const expectations = expectationsFor(fixtureDir)
    const report = evaluate({
      expectations,
      // The shape a bug would produce: a snapshot that was constructed but
      // never populated. Every object would read as "absent" — or, if the
      // report trusted an empty answer, as nothing to check at all.
      snapshot: emptySnapshot("public"),
      ledger: {
        present: true,
        rows: expectations.map((e) => ({
          filename: e.migration,
          state: "APPLIED" as const,
          checksum: null,
          appliedAt: new Date(),
          evidence: "APPLY",
          note: null,
        })),
      },
      strict: false,
      allowUnaccounted: false,
    })

    expect(report.outcome).toBe("NOT_CHECKED")
    expect(report.exitCode).toBe(3)
    expect(report.checkedRequirements).toBe(0)
    expect(report.totalRequirements).toBeGreaterThan(0)

    const text = render(report, "ops/migrations")
    expect(text).toContain("DID NOT CHECK")
    expect(text).toContain("no object was confirmed present")
    // It must not volunteer a verdict on the schema it never read.
    expect(text).not.toContain("SCHEMA BEHIND")
  })

  it("reports NOT CHECKED when the database cannot be reached, not PASS and not FAIL", async () => {
    const dead = conn("ubid_guard_no_such_database_12345")
    const report = await runGuard({
      migrationsDir: fixtureDir,
      db: {
        query: async (text: string, values?: unknown[]) => {
          await dead.connect()
          return dead.query(text, values)
        },
      },
    })
    expect(report.outcome).toBe("NOT_CHECKED")
    expect(report.exitCode).toBe(3)
    expect(report.notCheckedReason).toMatch(/does not exist/i)
  }, 60000)

  it("reports NOT CHECKED when a catalogue query is refused part way through", async () => {
    const client = await database([SHIPPING, SELLER_SCOPE, PAYMENT_EVENT, LEDGER])
    let calls = 0
    const flaky: SqlRunner = {
      query: (text, values) => {
        calls += 1
        if (calls > 2) return Promise.reject(new Error("permission denied for schema catalogue"))
        return client.query(text, values)
      },
    }
    const report = await runGuard({ migrationsDir: fixtureDir, db: flaky })
    // The same database passes when it is actually read. Half a read is not a pass.
    expect((await check(client)).outcome).toBe("PASS")
    expect(report.outcome).toBe("NOT_CHECKED")
    expect(report.exitCode).toBe(3)
  }, 60000)
})

describe("coverage that stops covering is reported, not assumed", () => {
  const UNACCOUNTED = "2026-12-25-ubid-guard-fixture-unaccounted.sql"

  it("exits non-zero on a migration statement nobody has accounted for", async () => {
    const dir = makeFixtureDir([LEDGER], {
      [UNACCOUNTED]: `CREATE TABLE IF NOT EXISTS ubid_guard_fixture (id text PRIMARY KEY);
                      DO $$ BEGIN PERFORM 1; END $$;`,
    })
    const client = await database([LEDGER, UNACCOUNTED], dir)

    const report = await check(client, { dir })
    // Nothing is missing from the schema; what is missing is a human statement
    // about a DO block the parser cannot read.
    expect(report.findings.every((f) => f.absent.length === 0)).toBe(true)
    expect(report.outcome).toBe("COVERAGE_UNACCOUNTED")
    expect(report.exitCode).toBe(2)
    expect(render(report, "ops/migrations")).toContain("COVERAGE NOT ACCOUNTED FOR")

    const lenient = await runGuard({
      migrationsDir: dir,
      db: runnerFor(client),
      allowUnaccounted: true,
    })
    expect(lenient.outcome).toBe("PASS")
    fs.rmSync(dir, { recursive: true, force: true })
  }, 60000)

  it("says plainly that a data-only migration cannot be verified from the schema", async () => {
    const dir = makeFixtureDir([LEDGER, "2026-09-02-php-offer-price-rules.sql"])
    const client = await database([LEDGER], dir)
    const report = await check(client, { dir })

    expect(statusOf(report, "2026-09-02-php-offer-price-rules.sql")).toBe("NO_CHECKABLE_OBJECTS")
    const text = render(report, "ops/migrations")
    expect(text).toContain("NOT VERIFIABLE FROM THE SCHEMA")
    expect(text).toContain("no ledger record")
    fs.rmSync(dir, { recursive: true, force: true })
  }, 60000)
})
