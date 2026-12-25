/**
 * Derives what each migration declares from the migration itself.
 *
 * A hand-written list of "tables uBid needs" rots the moment someone writes a
 * migration and forgets to extend it, which is the same failure mode the guard
 * exists to catch. So the expectation is read out of the .sql files: CREATE
 * TABLE / VIEW / INDEX / TRIGGER / FUNCTION, ALTER TABLE ... ADD COLUMN /
 * ADD CONSTRAINT / ALTER COLUMN ... SET NOT NULL, and the matching DROPs.
 *
 * The parser is deliberately narrow and loud. Any statement it does not turn
 * into a requirement is returned as an UncoveredStatement with a digest, and
 * the two categories that could hide real DDL — a DO block, and a statement
 * shape the parser does not recognise — have to be acknowledged by digest in
 * declared.ts. A guard that quietly stops covering things is worse than none.
 */

import crypto from "crypto"

import { DECLARED_REQUIREMENTS } from "./declared"
import {
  bareName,
  collapse,
  parenBody,
  splitStatements,
  stripParens,
  topLevelSplit,
} from "./sql"
import type {
  MigrationExpectation,
  ObjectKind,
  Requirement,
  UncoveredCategory,
  UncoveredStatement,
} from "./types"

const IDENT = String.raw`(?:"[^"]*"|[A-Za-z_][A-Za-z0-9_$]*)`
const QNAME = String.raw`(?:${IDENT}\.)?${IDENT}`

const re = (body: string): RegExp => new RegExp(body, "i")

const CREATE_TABLE = re(`^CREATE TABLE (?:IF NOT EXISTS )?(${QNAME})`)
const CREATE_VIEW = re(`^CREATE (?:OR REPLACE )?(?:MATERIALIZED )?VIEW (?:IF NOT EXISTS )?(${QNAME})`)
const CREATE_INDEX = re(
  `^CREATE (?:UNIQUE )?INDEX (?:CONCURRENTLY )?(?:IF NOT EXISTS )?(${IDENT}) ON (?:ONLY )?(${QNAME})`
)
const CREATE_FUNCTION = re(`^CREATE (?:OR REPLACE )?FUNCTION (${QNAME})`)
const CREATE_TRIGGER = re(`^CREATE (?:CONSTRAINT )?(?:OR REPLACE )?TRIGGER (${IDENT}) .*? ON (?:ONLY )?(${QNAME})`)
const ALTER_TABLE = re(`^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(${QNAME}) (.+)$`)
const DROP_TRIGGER = re(`^DROP TRIGGER (?:IF EXISTS )?(${IDENT}) ON (?:ONLY )?(${QNAME})`)
const DROP_INDEX = re(`^DROP INDEX (?:CONCURRENTLY )?(?:IF EXISTS )?(${QNAME})`)
const DROP_TABLE = re(`^DROP TABLE (?:IF EXISTS )?(${QNAME})`)
const DROP_VIEW = re(`^DROP (?:MATERIALIZED )?VIEW (?:IF EXISTS )?(${QNAME})`)
const DROP_FUNCTION = re(`^DROP FUNCTION (?:IF EXISTS )?(${QNAME})`)

const ADD_COLUMN = re(`^ADD COLUMN (?:IF NOT EXISTS )?(${IDENT})(?: (.*))?$`)
const ADD_CONSTRAINT = re(`^ADD CONSTRAINT (${IDENT})\\b`)
const SET_NOT_NULL = re(`^ALTER (?:COLUMN )?(${IDENT}) SET NOT NULL$`)
const DROP_NOT_NULL = re(`^ALTER (?:COLUMN )?(${IDENT}) DROP NOT NULL$`)
const DROP_CONSTRAINT = re(`^DROP CONSTRAINT (?:IF EXISTS )?(${IDENT})`)
const DROP_COLUMN = re(`^DROP COLUMN (?:IF EXISTS )?(${IDENT})`)

const UNNAMED_TABLE_CONSTRAINT = /^(PRIMARY KEY|UNIQUE|CHECK|FOREIGN KEY|EXCLUDE|LIKE)\b/i
const NAMED_TABLE_CONSTRAINT = re(`^CONSTRAINT (${IDENT})\\b`)

type Decl = { op: "add" | "drop"; kind: ObjectKind; relation: string; name: string }

type Classification = {
  decls: Decl[]
  category: UncoveredCategory | null
  unnamedConstraints: number
}

const none = (category: UncoveredCategory): Classification => ({
  decls: [],
  category,
  unnamedConstraints: 0,
})

export const digestOf = (text: string): string =>
  crypto.createHash("sha256").update(collapse(text)).digest("hex").slice(0, 16)

export const checksumOf = (text: string): string =>
  crypto.createHash("sha256").update(text).digest("hex")

const declaresNotNull = (definition: string | undefined): boolean =>
  definition !== undefined && /\bNOT\s+NULL\b/i.test(stripParens(definition))

function classifyColumnList(relation: string, body: string): Classification {
  const decls: Decl[] = []
  let unnamedConstraints = 0
  let category: UncoveredCategory | null = null

  for (const part of topLevelSplit(body, ",")) {
    const named = NAMED_TABLE_CONSTRAINT.exec(part)
    if (named) {
      decls.push({ op: "add", kind: "constraint", relation, name: bareName(named[1]) })
      continue
    }
    if (UNNAMED_TABLE_CONSTRAINT.test(part)) {
      unnamedConstraints += 1
      continue
    }
    const m = re(`^(${IDENT})(?: (.*))?$`).exec(part)
    if (!m) {
      category = "UNRECOGNISED"
      continue
    }
    const column = bareName(m[1])
    decls.push({ op: "add", kind: "column", relation, name: column })
    if (declaresNotNull(m[2])) {
      decls.push({ op: "add", kind: "not_null", relation, name: column })
    }
  }
  return { decls, category, unnamedConstraints }
}

function classifyAlterActions(relation: string, actions: string): Classification {
  const decls: Decl[] = []
  let category: UncoveredCategory | null = null

  for (const action of topLevelSplit(actions, ",")) {
    const added = ADD_COLUMN.exec(action)
    if (added) {
      const column = bareName(added[1])
      decls.push({ op: "add", kind: "column", relation, name: column })
      if (declaresNotNull(added[2])) {
        decls.push({ op: "add", kind: "not_null", relation, name: column })
      }
      continue
    }
    const constraint = ADD_CONSTRAINT.exec(action)
    if (constraint) {
      decls.push({ op: "add", kind: "constraint", relation, name: bareName(constraint[1]) })
      continue
    }
    const notNull = SET_NOT_NULL.exec(action)
    if (notNull) {
      decls.push({ op: "add", kind: "not_null", relation, name: bareName(notNull[1]) })
      continue
    }
    const nullable = DROP_NOT_NULL.exec(action)
    if (nullable) {
      decls.push({ op: "drop", kind: "not_null", relation, name: bareName(nullable[1]) })
      continue
    }
    const droppedConstraint = DROP_CONSTRAINT.exec(action)
    if (droppedConstraint) {
      decls.push({ op: "drop", kind: "constraint", relation, name: bareName(droppedConstraint[1]) })
      continue
    }
    const droppedColumn = DROP_COLUMN.exec(action)
    if (droppedColumn) {
      decls.push({ op: "drop", kind: "column", relation, name: bareName(droppedColumn[1]) })
      continue
    }
    category = "UNRECOGNISED"
  }
  return { decls, category, unnamedConstraints: 0 }
}

export function classifyStatement(text: string): Classification {
  const s = collapse(text)
  const head = s.toUpperCase()

  if (s.startsWith("\\")) return none("PSQL_META")
  if (/^(BEGIN|COMMIT|ROLLBACK|END|START TRANSACTION|SET |RESET |ANALYZE|VACUUM|CHECKPOINT)\b/.test(head)) {
    return none("TRANSACTION")
  }
  if (/^DO\b/.test(head)) return none("CONDITIONAL_BLOCK")
  if (/^(INSERT|UPDATE|DELETE|SELECT|WITH|TRUNCATE|COMMENT|GRANT|REVOKE|REFRESH)\b/.test(head)) {
    return none("DATA")
  }

  const table = CREATE_TABLE.exec(s)
  if (table) {
    const relation = bareName(table[1])
    const body = parenBody(s, table[0].length - 1)
    const decls: Decl[] = [{ op: "add", kind: "table", relation, name: "" }]
    if (body === null) {
      // CREATE TABLE ... AS SELECT, or a shape with no column list.
      return { decls, category: "UNRECOGNISED", unnamedConstraints: 0 }
    }
    const inner = classifyColumnList(relation, body)
    return {
      decls: decls.concat(inner.decls),
      category: inner.category,
      unnamedConstraints: inner.unnamedConstraints,
    }
  }

  const view = CREATE_VIEW.exec(s)
  if (view) {
    return {
      decls: [{ op: "add", kind: "view", relation: bareName(view[1]), name: "" }],
      category: null,
      unnamedConstraints: 0,
    }
  }

  const index = CREATE_INDEX.exec(s)
  if (index) {
    return {
      decls: [
        { op: "add", kind: "index", relation: bareName(index[2]), name: bareName(index[1]) },
      ],
      category: null,
      unnamedConstraints: 0,
    }
  }

  const fn = CREATE_FUNCTION.exec(s)
  if (fn) {
    return {
      decls: [{ op: "add", kind: "function", relation: "", name: bareName(fn[1]) }],
      category: null,
      unnamedConstraints: 0,
    }
  }

  const trigger = CREATE_TRIGGER.exec(s)
  if (trigger) {
    return {
      decls: [
        { op: "add", kind: "trigger", relation: bareName(trigger[2]), name: bareName(trigger[1]) },
      ],
      category: null,
      unnamedConstraints: 0,
    }
  }

  const alter = ALTER_TABLE.exec(s)
  if (alter) return classifyAlterActions(bareName(alter[1]), alter[2])

  const dropTrigger = DROP_TRIGGER.exec(s)
  if (dropTrigger) {
    return {
      decls: [
        {
          op: "drop",
          kind: "trigger",
          relation: bareName(dropTrigger[2]),
          name: bareName(dropTrigger[1]),
        },
      ],
      category: null,
      unnamedConstraints: 0,
    }
  }

  const dropIndex = DROP_INDEX.exec(s)
  if (dropIndex) {
    return {
      decls: [{ op: "drop", kind: "index", relation: "", name: bareName(dropIndex[1]) }],
      category: null,
      unnamedConstraints: 0,
    }
  }

  const dropTable = DROP_TABLE.exec(s)
  if (dropTable) {
    return {
      decls: [{ op: "drop", kind: "table", relation: bareName(dropTable[1]), name: "" }],
      category: null,
      unnamedConstraints: 0,
    }
  }

  const dropView = DROP_VIEW.exec(s)
  if (dropView) {
    return {
      decls: [{ op: "drop", kind: "view", relation: bareName(dropView[1]), name: "" }],
      category: null,
      unnamedConstraints: 0,
    }
  }

  const dropFunction = DROP_FUNCTION.exec(s)
  if (dropFunction) {
    return {
      decls: [{ op: "drop", kind: "function", relation: "", name: bareName(dropFunction[1]) }],
      category: null,
      unnamedConstraints: 0,
    }
  }

  return none("UNRECOGNISED")
}

/**
 * An index name is unique per schema and a function is looked up by name, so
 * neither is keyed on its relation. A DROP INDEX does not name a table at all.
 */
const keyOf = (d: { kind: ObjectKind; relation: string; name: string }): string =>
  d.kind === "index" || d.kind === "function"
    ? `${d.kind}:${d.name}`
    : `${d.kind}:${d.relation}:${d.name}`

export type MigrationFile = { name: string; sql: string }

/**
 * Folds every migration in filename order into one set of live requirements.
 *
 * Order matters for the DROP-then-ADD pairs these files use to make a
 * constraint change re-runnable, and for the cross-file case: a requirement is
 * attributed to the LAST migration that declared it, because that is the file a
 * supervisor has to apply to get the current shape.
 */
export function buildExpectations(files: MigrationFile[]): MigrationExpectation[] {
  const live = new Map<string, Requirement>()
  const uncovered = new Map<string, UncoveredStatement[]>()
  const unnamed = new Map<string, number>()
  const checksums = new Map<string, string>()
  const ordered = [...files].sort((a, b) => a.name.localeCompare(b.name))

  for (const file of ordered) {
    checksums.set(file.name, checksumOf(file.sql))
    uncovered.set(file.name, [])
    unnamed.set(file.name, 0)

    for (const statement of splitStatements(file.sql)) {
      const { decls, category, unnamedConstraints } = classifyStatement(statement.text)
      unnamed.set(file.name, (unnamed.get(file.name) ?? 0) + unnamedConstraints)

      if (category !== null) {
        uncovered.get(file.name)?.push({
          migration: file.name,
          line: statement.line,
          category,
          digest: digestOf(statement.text),
          excerpt: collapse(statement.text).slice(0, 160),
          accountedFor: null,
        })
      }

      for (const decl of decls) {
        const key = keyOf(decl)
        if (decl.op === "drop") {
          live.delete(key)
          continue
        }
        live.set(key, {
          kind: decl.kind,
          relation: decl.relation,
          name: decl.name,
          migration: file.name,
          origin: "PARSED",
        })
      }
    }
  }

  for (const declared of DECLARED_REQUIREMENTS) {
    if (!checksums.has(declared.migration)) continue
    live.set(keyOf(declared), declared)
  }

  return ordered.map((file) => ({
    migration: file.name,
    checksum: checksums.get(file.name) ?? "",
    requirements: [...live.values()].filter((r) => r.migration === file.name),
    uncovered: uncovered.get(file.name) ?? [],
    unnamedConstraints: unnamed.get(file.name) ?? 0,
  }))
}
