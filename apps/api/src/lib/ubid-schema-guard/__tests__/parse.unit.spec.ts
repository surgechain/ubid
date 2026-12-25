/**
 * What the guard expects is read out of the migrations, so this file is about
 * the reading. The cases that matter are the ones where a naive reader gets it
 * wrong and the error is silent: a semicolon inside a plpgsql body, a
 * `NOT NULL` inside a CHECK, a DROP-then-ADD pair, and a DO block.
 */

import fs from "fs"
import path from "path"

import { ACKNOWLEDGED_STATEMENTS } from "../declared"
import { buildExpectations, classifyStatement } from "../parse"
import { splitStatements } from "../sql"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const read = (name: string) => fs.readFileSync(path.join(MIGRATIONS, name), "utf8")

const expectationFor = (name: string, sql?: string) =>
  buildExpectations([{ name, sql: sql ?? read(name) }])[0]

const has = (
  expectation: ReturnType<typeof expectationFor>,
  kind: string,
  relation: string,
  objectName: string
) =>
  expectation.requirements.some(
    (r) => r.kind === kind && r.relation === relation && r.name === objectName
  )

describe("the scanner", () => {
  it("does not split on a semicolon inside a dollar-quoted body", () => {
    const statements = splitStatements(`
      CREATE OR REPLACE FUNCTION f() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'no';
        RETURN NULL;
      END $$ LANGUAGE plpgsql;
      CREATE TABLE t (id text);
    `)
    expect(statements).toHaveLength(2)
    expect(statements[0].text).toContain("RAISE EXCEPTION")
    expect(statements[1].text.startsWith("CREATE TABLE")).toBe(true)
  })

  it("does not split on a semicolon inside a string literal or a comment", () => {
    const statements = splitStatements(`
      -- a comment with a ; in it
      INSERT INTO t (a) VALUES ('one; two');
      /* a /* nested */ block comment; */
      CREATE TABLE u (id text);
    `)
    expect(statements).toHaveLength(2)
    expect(statements[0].text).toContain("one; two")
  })

  it("ends a psql meta-command at the newline, not at a semicolon", () => {
    const statements = splitStatements("\\echo 'hello'\nCREATE TABLE t (id text);")
    expect(statements).toHaveLength(2)
    expect(statements[0].text).toBe("\\echo 'hello'")
  })

  it("reports the line a statement starts on", () => {
    const statements = splitStatements("\n\n\nCREATE TABLE t (id text);")
    expect(statements[0].line).toBe(4)
  })
})

describe("what a statement declares", () => {
  it("reads columns and named constraints out of CREATE TABLE, and counts the unnamed", () => {
    const expectation = expectationFor(
      "fixture.sql",
      `CREATE TABLE IF NOT EXISTS t (
         id text PRIMARY KEY,
         owner_id text NOT NULL,
         amount bigint,
         PRIMARY KEY (id, owner_id),
         CONSTRAINT t_amount_ck CHECK (amount IS NULL OR amount > 0)
       );`
    )
    expect(has(expectation, "table", "t", "")).toBe(true)
    expect(has(expectation, "column", "t", "owner_id")).toBe(true)
    expect(has(expectation, "not_null", "t", "owner_id")).toBe(true)
    expect(has(expectation, "constraint", "t", "t_amount_ck")).toBe(true)
    // An unnamed table constraint is named by Postgres, so the guard cannot
    // look it up. It is counted and reported rather than quietly dropped.
    expect(expectation.unnamedConstraints).toBe(1)
  })

  it("does not mistake a NOT NULL inside a CHECK body for a column's NOT NULL", () => {
    const expectation = expectationFor(
      "fixture.sql",
      `CREATE TABLE t (
         id text PRIMARY KEY,
         budget bigint,
         CONSTRAINT t_ck CHECK (budget IS NULL OR budget IS NOT NULL)
       );`
    )
    expect(has(expectation, "column", "t", "budget")).toBe(true)
    expect(has(expectation, "not_null", "t", "budget")).toBe(false)
  })

  it("reads every ADD COLUMN out of one ALTER TABLE", () => {
    const expectation = expectationFor(
      "fixture.sql",
      `ALTER TABLE t
         ADD COLUMN IF NOT EXISTS a text,
         ADD COLUMN IF NOT EXISTS b numeric,
         ADD COLUMN IF NOT EXISTS c jsonb;`
    )
    for (const column of ["a", "b", "c"]) {
      expect(has(expectation, "column", "t", column)).toBe(true)
    }
  })

  it("nets a DROP CONSTRAINT / ADD CONSTRAINT pair to a requirement", () => {
    const expectation = expectationFor(
      "fixture.sql",
      `ALTER TABLE t DROP CONSTRAINT IF EXISTS t_ck;
       ALTER TABLE t ADD CONSTRAINT t_ck CHECK (a IN ('X','Y'));`
    )
    expect(has(expectation, "constraint", "t", "t_ck")).toBe(true)
  })

  it("does not require a constraint that is only dropped", () => {
    const expectation = expectationFor(
      "fixture.sql",
      `CREATE TABLE t (a text, CONSTRAINT t_ck CHECK (a <> ''));
       ALTER TABLE t DROP CONSTRAINT t_ck;`
    )
    expect(has(expectation, "constraint", "t", "t_ck")).toBe(false)
    expect(has(expectation, "table", "t", "")).toBe(true)
  })

  it("treats a DO block as opaque rather than guessing which branch runs", () => {
    const classified = classifyStatement(
      "DO $$ BEGIN ALTER TABLE t ADD CONSTRAINT t_ck CHECK (a > 0); END $$"
    )
    expect(classified.decls).toHaveLength(0)
    expect(classified.category).toBe("CONDITIONAL_BLOCK")
  })

  it("classifies data and transaction statements as declaring no object", () => {
    expect(classifyStatement("BEGIN").category).toBe("TRANSACTION")
    expect(classifyStatement("INSERT INTO t (a) VALUES (1)").category).toBe("DATA")
    expect(classifyStatement("\\pset tuples_only off").category).toBe("PSQL_META")
  })
})

describe("the real ops/migrations/ directory", () => {
  const files = fs
    .readdirSync(MIGRATIONS)
    .filter((n) => n.endsWith(".sql"))
    .map((name) => ({ name, sql: read(name) }))
  const expectations = buildExpectations(files)
  const find = (name: string) => expectations.find((e) => e.migration === name)

  it("🔑 derives the column whose absence caused the shipping incident", () => {
    const sellerScope = find("2026-12-25-ubid-variant-shipping-seller-scope.sql")
    expect(sellerScope).toBeDefined()
    expect(has(sellerScope!, "column", "ubid_variant_shipping", "seller_id")).toBe(true)
    expect(has(sellerScope!, "not_null", "ubid_variant_shipping", "seller_id")).toBe(true)
    expect(has(sellerScope!, "constraint", "ubid_variant_shipping", "ubid_vs_seller_source_ref_ck"))
      .toBe(true)
  })

  it("🔑 derives the tables whose absence would have 500'd the Wanted routes", () => {
    const wanted = find("2026-12-25-ubid-wanted.sql")
    expect(wanted).toBeDefined()
    expect(has(wanted!, "table", "ubid_wanted_post", "")).toBe(true)
    expect(has(wanted!, "table", "ubid_wanted_response", "")).toBe(true)
    expect(has(wanted!, "index", "ubid_wanted_response", "ubid_wr_one_active_uk")).toBe(true)
  })

  it("attributes a replaced view to the migration that last defined it", () => {
    const payoutHold = find("2026-09-04-ubid-payout-hold.sql")
    const ledger = find("2026-09-04-ubid-ledger.sql")
    expect(has(payoutHold!, "view", "ubid_seller_balance", "")).toBe(true)
    expect(has(ledger!, "view", "ubid_seller_balance", "")).toBe(false)
  })

  it("names the data-only migration as declaring nothing checkable", () => {
    expect(find("2026-09-02-php-offer-price-rules.sql")?.requirements).toHaveLength(0)
  })

  it("🔑 accounts for every statement it cannot turn into a check", () => {
    const risky = expectations.flatMap((e) =>
      e.uncovered.filter(
        (u) => u.category === "CONDITIONAL_BLOCK" || u.category === "UNRECOGNISED"
      )
    )
    expect(risky.length).toBeGreaterThan(0)
    const unaccounted = risky.filter(
      (u) =>
        !ACKNOWLEDGED_STATEMENTS.some(
          (a) => a.migration === u.migration && a.digest === u.digest
        )
    )
    // A new or edited DO block lands here. That is the signal, not a nuisance:
    // acknowledge it in declared.ts with the reason it cannot be checked.
    expect(
      unaccounted.map((u) => `${u.migration}:${u.line} digest=${u.digest}`)
    ).toEqual([])
  })
})
