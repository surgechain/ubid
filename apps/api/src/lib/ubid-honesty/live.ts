/**
 * The live pass: is what the storefront would show RIGHT NOW actually backed?
 *
 * Read-only. Every statement below is a SELECT; nothing in this file inserts,
 * updates, deletes or changes a flag, and the audit must never be reachable
 * from a request path. `price` alone carries three append-only
 * ubid_price_recorder_* triggers, so a single stray UPDATE here would
 * permanently manufacture the fabricated "was" prices C-12 exists to prevent.
 *
 * TWO QUESTIONS.
 *
 *  1. PESO PRICES. Does any buyer-visible PHP price lack provenance?
 *     ⤷ REUSED, not rewritten: `assessLaunchGate` from
 *       apps/api/src/lib/ubid-fx/assert.ts, which runs ubid-fx/detect.ts over
 *       ubid_php_price_provenance and the constant-ratio partitions. A second
 *       detector here would be a second, differently-wrong detector — the same
 *       argument ubid-fx/detect.ts makes for reusing `constantFxRatio` from
 *       scripts/ph-supply/pricing.ts instead of rewriting the ratio test. Its
 *       three-state verdict maps straight onto ours: not probed →
 *       COULD_NOT_CHECK, failed → VIOLATION, passed → nothing to report.
 *
 *  2. FLAGS. Is any ubid_engagement_flag enabled whose backing data cannot
 *     support what it switches on? Presence of the relations and columns the
 *     surface reads, plus a row-content assertion where presence is not enough
 *     — welcome_wheel's odds totalling exactly 1,000,000 ppm being the case the
 *     build plan calls out by name.
 *
 * A DISABLED flag is not checked: it shows a buyer nothing, so there is nothing
 * to be dishonest about. That is reported as a count, not passed over in
 * silence.
 */

import { assessLaunchGate } from "../ubid-fx/assert"
import type { SqlRunner as FxSqlRunner } from "../ubid-fx/sql"

import { backingFor, FLAG_BACKING } from "./acknowledged"
import type { Finding } from "./types"

export type SqlRunner = {
  query: (
    text: string,
    values?: unknown[]
  ) => Promise<{ rows: Record<string, unknown>[] }>
}

export type FlagRow = { key: string; enabled: boolean; config: string }

export type LiveResult = {
  findings: Finding[]
  /**
   * Enabled flags whose backing was actually evaluated. Reported so a reader
   * can tell the flag pass RAN: "no violations" and "nothing was looked at"
   * print identically otherwise, which is the confusion this audit exists to
   * stop making.
   */
  examinedFlags: string[]
  /** Flags that are off, and therefore show a buyer nothing. */
  disabledFlags: string[]
  /** Entries in FLAG_BACKING with no row in ubid_engagement_flag. */
  orphanFlagDeclarations: string[]
}

const unchecked = (
  where: string,
  detail: string,
  remedy: string,
  rule: Finding["rule"]
): Finding => ({
  pass: "LIVE",
  rule,
  status: "COULD_NOT_CHECK",
  where,
  detail,
  digest: "",
  why: null,
  remedy,
})

/** ── 1 · Peso-price provenance, delegated whole to ubid-fx ──────────────── */
export async function checkFxProvenance(db: SqlRunner): Promise<Finding[]> {
  let verdict: Awaited<ReturnType<typeof assessLaunchGate>>
  try {
    verdict = await assessLaunchGate(db as FxSqlRunner)
  } catch (error) {
    return [
      unchecked(
        "ubid-fx launch gate",
        `the FX provenance gate threw: ${
          error instanceof Error ? error.message : String(error)
        }`,
        "No peso price was shown to have provenance. Run `bun run ops/fx/check.ts` " +
          "on its own to see the gate's own report.",
        "FX_PROVENANCE"
      ),
    ]
  }

  if (!verdict.probed) {
    return verdict.reasons.map((reason) =>
      unchecked(
        "ubid-fx launch gate",
        reason,
        "Until the provenance schema is there, NO buyer-visible peso price can be " +
          "shown to trace to a seller-set price or a recorded FX observation. " +
          "Apply ops/migrations/2026-12-25-ubid-fx-provenance.sql, then re-run.",
        "FX_PROVENANCE"
      )
    )
  }

  return verdict.reasons.map((reason) => ({
    pass: "LIVE" as const,
    rule: "FX_PROVENANCE" as const,
    status: "VIOLATION" as const,
    where: "ubid-fx launch gate",
    detail: reason,
    digest: "",
    why: null,
    remedy:
      "A peso figure on a product page must trace to a real seller-set price or " +
      "to a recorded FX observation carrying a rate, a source and the date it was " +
      "observed (ADR-004 ruling 8). See `bun run ops/fx/check.ts` for the full list.",
  }))
}

/** ── 2 · Flag backing ───────────────────────────────────────────────────── */

export async function readFlags(db: SqlRunner): Promise<FlagRow[]> {
  const { rows } = await db.query(
    `SELECT key, enabled, config::text AS config
       FROM ubid_engagement_flag
      ORDER BY key`
  )
  return rows.map((r) => ({
    key: String(r.key),
    enabled: r.enabled === true,
    config: String(r.config ?? "{}"),
  }))
}

/** Which of the named relations / relation.column pairs the database has. */
export async function missingObjects(
  db: SqlRunner,
  required: readonly string[]
): Promise<string[]> {
  const relations = [...new Set(required.map((r) => r.split(".")[0]))]
  const { rows: relationRows } = await db.query(
    `SELECT c.relname AS name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r','p','v','m')
        AND c.relname = ANY($1::text[])`,
    [relations]
  )
  const present = new Set(relationRows.map((r) => String(r.name)))

  const { rows: columnRows } = await db.query(
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = ANY($1::text[])`,
    [relations]
  )
  const columns = new Set(
    columnRows.map((r) => `${String(r.table_name)}.${String(r.column_name)}`)
  )

  return required.filter((requirement) => {
    const [relation, column] = requirement.split(".")
    if (!present.has(relation)) return true
    return column !== undefined && !columns.has(requirement)
  })
}

export async function checkFlags(db: SqlRunner): Promise<LiveResult> {
  const findings: Finding[] = []
  const examinedFlags: string[] = []
  const disabledFlags: string[] = []

  let flags: FlagRow[]
  try {
    flags = await readFlags(db)
  } catch (error) {
    return {
      findings: [
        unchecked(
          "ubid_engagement_flag",
          `could not be read: ${error instanceof Error ? error.message : String(error)}`,
          "Not one engagement surface was verified. If the table is absent, apply " +
            "ops/migrations/2026-12-25-ubid-engagement.sql; `flagFor` fails closed, " +
            "so the surfaces are dark, but this gate proved nothing either way.",
          "FLAG_BACKING"
        ),
      ],
      examinedFlags: [],
      disabledFlags: [],
      orphanFlagDeclarations: [],
    }
  }

  const known = new Set(flags.map((f) => f.key))
  const orphanFlagDeclarations = FLAG_BACKING.map((f) => f.key).filter(
    (k) => !known.has(k)
  )

  for (const flag of flags) {
    if (!flag.enabled) {
      disabledFlags.push(flag.key)
      continue
    }

    const backing = backingFor(flag.key)
    if (!backing) {
      findings.push(
        unchecked(
          `ubid_engagement_flag.${flag.key}`,
          `enabled, and no backing rule is declared for it — what it shows a buyer was NOT examined (config: ${flag.config})`,
          `Add a FLAG_BACKING entry for '${flag.key}' in ` +
            "apps/api/src/lib/ubid-honesty/acknowledged.ts naming the relations its " +
            "surface reads, with an assertion if presence alone is not enough — or " +
            "turn the flag off.",
          "FLAG_UNDECLARED"
        )
      )
      continue
    }

    examinedFlags.push(flag.key)

    let absent: string[]
    try {
      absent = await missingObjects(db, backing.requires)
    } catch (error) {
      findings.push(
        unchecked(
          `ubid_engagement_flag.${flag.key}`,
          `the catalogue probe failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          "The flag is on and its backing is unverified.",
          "FLAG_BACKING"
        )
      )
      continue
    }

    if (absent.length > 0) {
      findings.push({
        pass: "LIVE",
        rule: "FLAG_BACKING",
        status: "VIOLATION",
        where: `ubid_engagement_flag.${flag.key}`,
        detail:
          `enabled, but the data behind it is absent: ${absent.join(", ")}. ` +
          `What it switches on: ${backing.why}`,
        digest: "",
        why: null,
        remedy:
          `Apply the migration that declares ${absent[0]} (run ` +
          "`bun run ops/schema-guard/check.ts`, which names the file), or set " +
          `${flag.key} to false until it is there.`,
      })
      continue
    }

    if (!backing.assertion) continue

    let row: Record<string, unknown> | undefined
    try {
      const result = await db.query(backing.assertion.sql)
      row = result.rows[0]
    } catch (error) {
      findings.push(
        unchecked(
          `ubid_engagement_flag.${flag.key}`,
          `"${backing.assertion.name}" could not be evaluated: ${
            error instanceof Error ? error.message : String(error)
          }`,
          "The relations are present but the assertion did not run, so this flag's " +
            "row content is unexamined.",
          "FLAG_BACKING"
        )
      )
      continue
    }

    if (!row) {
      findings.push(
        unchecked(
          `ubid_engagement_flag.${flag.key}`,
          `"${backing.assertion.name}" returned no row`,
          "An assertion with no row to judge has judged nothing.",
          "FLAG_BACKING"
        )
      )
      continue
    }

    const wrong = backing.assertion.verdict(row)
    if (wrong !== null) {
      findings.push({
        pass: "LIVE",
        rule: "FLAG_BACKING",
        status: "VIOLATION",
        where: `ubid_engagement_flag.${flag.key}`,
        detail: `enabled, and ${wrong}`,
        digest: "",
        why: null,
        remedy:
          `Fix the backing rows, or set ${flag.key} to false. This gate changes ` +
          "neither: it reads.",
      })
    }
  }

  return { findings, examinedFlags, disabledFlags, orphanFlagDeclarations }
}

export async function runLivePass(db: SqlRunner): Promise<LiveResult> {
  const fx = await checkFxProvenance(db)
  const flags = await checkFlags(db)
  return { ...flags, findings: [...fx, ...flags.findings] }
}
