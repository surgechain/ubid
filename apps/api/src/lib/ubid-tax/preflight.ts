/**
 * What would happen if the withheld tax migrations were applied right now.
 *
 * The three migrations are absent from this database on purpose, and their
 * absence is recorded WITHHELD in ubid_migration. What no tool could answer
 * until now is the question an operator actually has before running them: WHO
 * GOES DOWN, AND FOR HOW LONG. Applying 2026-12-25-ubid-ph-vat.sql creates
 * `ubid_tax_policy` with PH STANDARD in state UNRULED; the mere existence of
 * that row is what opts the jurisdiction into governance
 * (apps/api/src/lib/ubid-tax/cart.ts keys on it); a live Philippines sales
 * region exists; createCartWorkflow auto-fills the country code from a
 * single-country region and immediately runs the governed tax workflow. So cart
 * CREATION — not checkout — starts failing at that COMMIT, for every PH buyer,
 * and keeps failing until a ruling is ACTIVE.
 *
 * This module reports that before it happens, as facts read from the live
 * database rather than inferences:
 *
 *   * which jurisdictions the migrations would opt in, read out of the
 *     migration's own seed INSERT rather than hard-coded here, so a
 *     jurisdiction added to that file is reported without touching this one;
 *   * whether each already has a RULED policy, naming each outstanding ruling;
 *   * whether there is a live sales region pointing buyers at that country at
 *     all, and how many carts and orders are in it — the size of the outage;
 *   * therefore, per jurisdiction, WOULD CARTS START FAILING, with the reason
 *     code the 400 would carry;
 *   * and the other reason not to switch VAT on blind: the ledger precision
 *     exposure, counted against real prices in this database.
 *
 * ── Nothing here applies anything ─────────────────────────────────────────
 *
 * Every statement is a read. The module writes nothing, and it deliberately
 * does not offer an "apply" — a tool that applies hand-written SQL on the
 * strength of its own green light is how a half-considered migration reaches
 * production. It names what would happen and stops.
 *
 * ── Nothing here supplies a rate ──────────────────────────────────────────
 *
 * The precision survey needs a rate and a pricing mode to say anything at all,
 * and it takes both from the caller. With neither supplied it reports NOT
 * ASSESSED and says why, which is an honest answer; assuming a rate in order to
 * produce a number would make this tool the thing that smuggled a default in.
 */

import { surveyRepresentability } from "./invariants"
import { outstandingRulings } from "./policy"
import type { PricingMode, SqlRunner, TaxPolicy, TaxScope } from "./types"

export interface MigrationLedgerState {
  filename: string
  /** Null when ubid_migration has no row for it: unaccounted, not withheld. */
  state: "APPLIED" | "WITHHELD" | null
  note: string | null
}

export interface GovernedJurisdictionPreflight {
  jurisdiction: string
  /** Scopes the migration seeds for it, in the migration's own order. */
  scopes_seeded: readonly string[]
  /** Where governance comes from: the withheld file, this database, or both. */
  governance_source: "MIGRATION" | "ALREADY_PRESENT" | "BOTH"
  /** The STANDARD policy as it stands today, or null if the table is absent. */
  standard_policy: {
    state: string
    outstanding_rulings: readonly string[]
    in_force: boolean
  } | null
  /** A live Medusa sales region that puts buyers in this country, if any. */
  live_sales_region: {
    id: string
    name: string
    currency_code: string
    automatic_taxes: boolean
  } | null
  /** Live upstream tax configuration for the country. Null means not read. */
  upstream: {
    tax_region_id: string | null
    default_rate_percent: number | null
  }
  /** Blast radius, as counted. Null where the table could not be read. */
  open_carts: number | null
  orders: number | null
  /** The verdict for this jurisdiction. */
  carts_would_fail: boolean
  reason_code: string | null
  detail: string
}

export interface PrecisionPreflight {
  assessed: boolean
  rate_bps: number | null
  pricing_mode: PricingMode | null
  /** Why it was not assessed. Empty when it was. */
  not_assessed_because: string | null
  sampled: number
  unrepresentable: number
  /** Where the sampled amounts came from, so the number can be checked. */
  sources: Record<string, number>
  examples: readonly { amount_minor: number; source: string }[]
}

export type PreflightVerdict =
  | "ALREADY_APPLIED"
  | "OUTAGE_IF_APPLIED"
  | "NO_OUTAGE"
  | "NOT_CHECKED"

export interface PreflightReport {
  server_now: string
  policy_table_present: boolean
  ledger_table_present: boolean
  migrations: readonly MigrationLedgerState[]
  jurisdictions: readonly GovernedJurisdictionPreflight[]
  precision: PrecisionPreflight
  verdict: PreflightVerdict
  blockers: readonly string[]
  not_checked_because: string | null
}

export interface PreflightOptions {
  /** The rate under consideration. NOT a default — null means "not supplied". */
  rate_bps?: number | null
  pricing_mode?: PricingMode | null
  /** How many live prices to survey for the precision check. */
  sample_limit?: number
  /** The text of 2026-12-25-ubid-ph-vat.sql, for the seeded jurisdictions. */
  phVatMigrationSql?: string | null
}

const WITHHELD = [
  "2026-12-25-ubid-ph-vat.sql",
  "2026-12-25-ubid-tax-governance.sql",
  "2026-12-25-ubid-tax-governance-2.sql",
] as const

const relationExists = async (knex: SqlRunner, relation: string): Promise<boolean> => {
  const { rows } = await knex.raw(
    `SELECT to_regclass('public.' || :r) IS NOT NULL AS present`,
    { r: relation }
  )
  return rows[0]?.present === true
}

const countOf = async (
  knex: SqlRunner,
  sql: string,
  binds: Record<string, unknown>
): Promise<number | null> => {
  try {
    const { rows } = await knex.raw(sql, binds)
    const n = Number(rows[0]?.n)
    return Number.isFinite(n) ? n : null
  } catch {
    // A table this database does not have in the shape assumed is reported as
    // "not counted", never as zero. A zero here would read as "nobody is
    // affected", which is the single most dangerous thing this report could say
    // wrongly.
    return null
  }
}

/**
 * The jurisdictions and scopes the PH migration seeds, read out of its own
 * INSERT.
 *
 * Parsed rather than hard-coded so that a jurisdiction added to that file
 * cannot be opted into governance without this report naming it. If the file
 * cannot be read the result is empty and the caller reports that it could not
 * determine the list — not that the list is empty.
 */
export const seededJurisdictions = (
  migrationSql: string
): Map<string, string[]> => {
  const seeded = new Map<string, string[]>()
  const insertAt = migrationSql.search(/INSERT\s+INTO\s+ubid_tax_policy\b/i)
  if (insertAt < 0) return seeded

  const tail = migrationSql.slice(insertAt)
  const stop = tail.search(/ON\s+CONFLICT/i)
  const values = stop > 0 ? tail.slice(0, stop) : tail

  for (const match of values.matchAll(
    /\(\s*'([A-Za-z]{2})'\s*,\s*'(STANDARD|ZERO_RATED|EXEMPT)'/g
  )) {
    const jurisdiction = match[1].toUpperCase()
    const scopes = seeded.get(jurisdiction) ?? []
    if (!scopes.includes(match[2])) scopes.push(match[2])
    seeded.set(jurisdiction, scopes)
  }
  return seeded
}

const readLedger = async (knex: SqlRunner): Promise<MigrationLedgerState[]> => {
  const rows: MigrationLedgerState[] = WITHHELD.map((filename) => ({
    filename,
    state: null,
    note: null,
  }))
  if (!(await relationExists(knex, "ubid_migration"))) return rows

  const result = await knex.raw(
    `SELECT filename, state, note FROM ubid_migration WHERE filename = ANY(:files)`,
    { files: [...WITHHELD] }
  )
  for (const row of result.rows) {
    const target = rows.find((r) => r.filename === String(row.filename))
    if (!target) continue
    target.state = String(row.state) === "WITHHELD" ? "WITHHELD" : "APPLIED"
    target.note = typeof row.note === "string" ? row.note : null
  }
  return rows
}

const loadPolicyRow = async (
  knex: SqlRunner,
  jurisdiction: string,
  scope: TaxScope
): Promise<TaxPolicy | null> => {
  const { rows } = await knex.raw(
    `SELECT jurisdiction, scope, state, rate_bps, pricing_mode, statutory_taxpayer,
            registration_state, tin, medusa_tax_rate_id, medusa_tax_region_id,
            ruling_ref, ruled_by, ruled_at
       FROM ubid_tax_policy
      WHERE jurisdiction = :j AND scope = :s`,
    { j: jurisdiction, s: scope }
  )
  if (!rows.length) return null
  const row = rows[0]
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null)
  return {
    jurisdiction: String(row.jurisdiction),
    scope: String(row.scope) as TaxScope,
    state: String(row.state) as TaxPolicy["state"],
    rate_bps: row.rate_bps === null ? null : Number(row.rate_bps),
    pricing_mode: str(row.pricing_mode) as PricingMode | null,
    statutory_taxpayer: str(row.statutory_taxpayer) as TaxPolicy["statutory_taxpayer"],
    registration_state: str(row.registration_state) as TaxPolicy["registration_state"],
    tin: str(row.tin),
    medusa_tax_rate_id: str(row.medusa_tax_rate_id),
    medusa_tax_region_id: str(row.medusa_tax_region_id),
    ruling_ref: str(row.ruling_ref),
    ruled_by: str(row.ruled_by),
    ruled_at: row.ruled_at instanceof Date ? row.ruled_at : str(row.ruled_at),
  }
}

/**
 * Sample real prices from this database, in minor units.
 *
 * These are the amounts upstream's `calculateTaxTotal` would multiply by the
 * rate, un-rounded, before apps/api/src/lib/ubid-ledger/allocation.ts calls
 * `toMinor()` on the result. Cart and order line prices are stored as decimals;
 * the shift to minor units here is exact because it is done on the numeric value
 * server-side (`* 100`), and any row whose price is not a whole number of
 * centavos is already a precision problem of its own and is reported as one.
 *
 * Every source is probed with to_regclass first and a source this database does
 * not have is omitted from the count rather than counted as zero.
 */
const sampleTaxableAmounts = async (
  knex: SqlRunner,
  country: string,
  limit: number
): Promise<{ amounts: { amount_minor: number; source: string }[]; sources: Record<string, number> }> => {
  const amounts: { amount_minor: number; source: string }[] = []
  const sources: Record<string, number> = {}

  const probes: { source: string; relations: string[]; sql: string }[] = [
    {
      source: "cart_line_item.unit_price",
      relations: ["cart_line_item", "cart", "cart_address"],
      sql: `SELECT DISTINCT (li.unit_price * 100)::bigint AS minor
              FROM cart_line_item li
              JOIN cart c ON c.id = li.cart_id
              JOIN cart_address a ON a.id = c.shipping_address_id
             WHERE lower(a.country_code) = :c
               AND c.completed_at IS NULL AND c.deleted_at IS NULL
               AND li.unit_price IS NOT NULL
             LIMIT :lim`,
    },
    {
      source: "order_line_item.unit_price",
      relations: ["order_line_item", "order_item", "order", "order_address"],
      sql: `SELECT DISTINCT (li.unit_price * 100)::bigint AS minor
              FROM order_line_item li
              JOIN order_item oi ON oi.item_id = li.id
              JOIN "order" o ON o.id = oi.order_id
              JOIN order_address a ON a.id = o.shipping_address_id
             WHERE lower(a.country_code) = :c
               AND li.unit_price IS NOT NULL
             LIMIT :lim`,
    },
    {
      source: "order_shipping_method.amount",
      relations: ["order_shipping_method", "order_shipping", "order", "order_address"],
      sql: `SELECT DISTINCT (sm.amount * 100)::bigint AS minor
              FROM order_shipping_method sm
              JOIN order_shipping os ON os.shipping_method_id = sm.id
              JOIN "order" o ON o.id = os.order_id
              JOIN order_address a ON a.id = o.shipping_address_id
             WHERE lower(a.country_code) = :c
               AND sm.amount IS NOT NULL
             LIMIT :lim`,
    },
  ]

  for (const probe of probes) {
    const present = await Promise.all(
      probe.relations.map((relation) => relationExists(knex, relation))
    )
    if (present.some((p) => !p)) continue

    try {
      const { rows } = await knex.raw(probe.sql, { c: country, lim: limit })
      let counted = 0
      for (const row of rows) {
        const minor = Number(row.minor)
        if (!Number.isSafeInteger(minor)) continue
        amounts.push({ amount_minor: minor, source: probe.source })
        counted += 1
      }
      sources[probe.source] = counted
    } catch {
      // Reported by omission rather than as zero, for the same reason countOf
      // returns null: an unread source must not look like an empty one.
    }
  }

  return { amounts, sources }
}

/**
 * The whole report. Read-only, and every unknown stays an unknown.
 */
export const preflight = async (
  knex: SqlRunner,
  options: PreflightOptions = {}
): Promise<PreflightReport> => {
  const sampleLimit = options.sample_limit ?? 200
  const blockers: string[] = []

  const policyTablePresent = await relationExists(knex, "ubid_tax_policy")
  const ledgerTablePresent = await relationExists(knex, "ubid_migration")
  const migrations = await readLedger(knex)

  // Which jurisdictions the withheld file would opt in, plus any this database
  // already governs. A row that is already here is already governing carts, so
  // it belongs in the report whether or not the file mentions it.
  const seeded = options.phVatMigrationSql
    ? seededJurisdictions(options.phVatMigrationSql)
    : new Map<string, string[]>()

  if (options.phVatMigrationSql && seeded.size === 0) {
    blockers.push(
      "could not read any seeded jurisdiction out of 2026-12-25-ubid-ph-vat.sql; " +
        "the list of jurisdictions this would govern is therefore INCOMPLETE, not empty"
    )
  }

  const existing = new Map<string, string[]>()
  if (policyTablePresent) {
    const { rows } = await knex.raw(
      `SELECT jurisdiction, scope FROM ubid_tax_policy ORDER BY jurisdiction, scope`
    )
    for (const row of rows) {
      const j = String(row.jurisdiction).toUpperCase()
      const scopes = existing.get(j) ?? []
      scopes.push(String(row.scope))
      existing.set(j, scopes)
    }
  }

  const allJurisdictions = [...new Set([...seeded.keys(), ...existing.keys()])].sort()

  const jurisdictions: GovernedJurisdictionPreflight[] = []
  for (const jurisdiction of allJurisdictions) {
    const country = jurisdiction.toLowerCase()
    const inMigration = seeded.has(jurisdiction)
    const inDatabase = existing.has(jurisdiction)

    const policy = policyTablePresent
      ? await loadPolicyRow(knex, jurisdiction, "STANDARD")
      : null

    const outstanding = policy ? outstandingRulings(policy) : []
    const inForce =
      policy?.state === "ACTIVE" &&
      policy.medusa_tax_rate_id !== null &&
      policy.medusa_tax_region_id !== null

    // The live sales region is what decides whether anybody is standing in this
    // jurisdiction at all. A governed country with no sales region pointing at
    // it has no carts to break.
    let liveRegion: GovernedJurisdictionPreflight["live_sales_region"] = null
    if (
      (await relationExists(knex, "region")) &&
      (await relationExists(knex, "region_country"))
    ) {
      try {
        const { rows } = await knex.raw(
          `SELECT r.id, r.name, r.currency_code, r.automatic_taxes
             FROM region r
             JOIN region_country rc ON rc.region_id = r.id
            WHERE lower(rc.iso_2) = :c AND r.deleted_at IS NULL
            LIMIT 1`,
          { c: country }
        )
        if (rows.length) {
          liveRegion = {
            id: String(rows[0].id),
            name: String(rows[0].name),
            currency_code: String(rows[0].currency_code),
            automatic_taxes: rows[0].automatic_taxes === true,
          }
        }
      } catch {
        liveRegion = null
      }
    }

    let taxRegionId: string | null = null
    let defaultRatePercent: number | null = null
    if (await relationExists(knex, "tax_region")) {
      const { rows } = await knex.raw(
        `SELECT id FROM tax_region
          WHERE country_code = :c AND province_code IS NULL AND deleted_at IS NULL
          LIMIT 1`,
        { c: country }
      )
      taxRegionId = rows.length ? String(rows[0].id) : null
      if (taxRegionId && (await relationExists(knex, "tax_rate"))) {
        const rate = await knex.raw(
          `SELECT rate FROM tax_rate
            WHERE tax_region_id = :r AND is_default = true AND deleted_at IS NULL
            LIMIT 1`,
          { r: taxRegionId }
        )
        defaultRatePercent =
          rate.rows.length && rate.rows[0].rate !== null ? Number(rate.rows[0].rate) : null
      }
    }

    const openCarts = await countOf(
      knex,
      `SELECT count(*)::int AS n
         FROM cart c JOIN cart_address a ON a.id = c.shipping_address_id
        WHERE lower(a.country_code) = :c
          AND c.completed_at IS NULL AND c.deleted_at IS NULL`,
      { c: country }
    )
    const orders = await countOf(
      knex,
      `SELECT count(*)::int AS n
         FROM "order" o JOIN order_address a ON a.id = o.shipping_address_id
        WHERE lower(a.country_code) = :c`,
      { c: country }
    )

    // The verdict. This mirrors assertTaxGovernedForAddress in ./cart.ts: a
    // governed jurisdiction whose STANDARD policy is not ruled refuses, and one
    // that is ruled but not in force refuses too.
    let wouldFail = false
    let reasonCode: string | null = null
    let detail: string

    if (!policy && !inMigration) {
      detail =
        `governed by an existing policy row set this database already carries, but it has no ` +
        `STANDARD scope. assertRuled() refuses with TAX_POLICY_MISSING for every cart here.`
      wouldFail = true
      reasonCode = "TAX_POLICY_MISSING"
    } else if (!policy) {
      detail =
        `would be opted into governance by 2026-12-25-ubid-ph-vat.sql, which seeds ` +
        `${(seeded.get(jurisdiction) ?? []).join(", ")} in state UNRULED. No ruling exists, so from ` +
        `the moment that migration COMMITs every cart in this jurisdiction is refused — cart ` +
        `CREATION, not just checkout, because createCartWorkflow auto-fills the country code ` +
        `from a single-country region and runs the governed tax workflow immediately.`
      wouldFail = true
      reasonCode = "TAX_POLICY_UNRULED"
    } else if (outstanding.length > 0) {
      detail =
        `STANDARD is ${policy.state} with ${outstanding.length} ruling(s) outstanding: ` +
        `${outstanding.join("; ")}. Every cart here is refused until they are recorded.`
      wouldFail = true
      reasonCode = "TAX_POLICY_UNRULED"
    } else if (policy.state === "SUSPENDED") {
      detail =
        `STANDARD carries a complete ruling but is SUSPENDED, which assertRuled() rejects ` +
        `deliberately — honouring a suspended policy would make the suspension decorative.`
      wouldFail = true
      reasonCode = "TAX_POLICY_UNRULED"
    } else if (!inForce) {
      detail =
        `STANDARD is ${policy.state} with every ruling made, but no upstream tax_rate is linked, ` +
        `so @medusajs/tax would return an empty tax-line list and the cart is refused.`
      wouldFail = true
      reasonCode = "RULED_BUT_NOT_ACTIVE"
    } else if (taxRegionId === null) {
      detail =
        `STANDARD is ACTIVE but there is no live tax_region for '${country}'. ` +
        `tax-module-service.js:176 returns [] before any rate is consulted.`
      wouldFail = true
      reasonCode = "TAX_REGION_MISSING"
    } else if (defaultRatePercent === null) {
      detail =
        `STANDARD is ACTIVE and the tax_region exists, but it carries no live default tax_rate. ` +
        `A region without a rate charges nothing and reports nothing.`
      wouldFail = true
      reasonCode = "TAX_RATE_MISSING"
    } else if (
      policy.rate_bps !== null &&
      Math.round(defaultRatePercent * 100) !== policy.rate_bps
    ) {
      detail =
        `the ruled rate (${policy.rate_bps} bps) disagrees with the upstream default rate ` +
        `(${Math.round(defaultRatePercent * 100)} bps). The invoice and the ruling must say the ` +
        `same thing, so every cart here is refused.`
      wouldFail = true
      reasonCode = "TAX_CONFIGURATION_DRIFT"
    } else {
      detail = `STANDARD is ACTIVE at ${policy.rate_bps} bps ${policy.pricing_mode} and upstream agrees. Carts are taxed, not refused.`
    }

    if (wouldFail && liveRegion) {
      blockers.push(
        `${jurisdiction}: ${reasonCode} — a live sales region ("${liveRegion.name}", ` +
          `${liveRegion.currency_code}, automatic_taxes=${liveRegion.automatic_taxes}) puts buyers in ` +
          `this country, so applying the migrations without a ruling closes it` +
          (openCarts === null ? "" : ` (${openCarts} open cart(s) right now)`)
      )
    }

    jurisdictions.push({
      jurisdiction,
      scopes_seeded: seeded.get(jurisdiction) ?? [],
      governance_source:
        inMigration && inDatabase ? "BOTH" : inDatabase ? "ALREADY_PRESENT" : "MIGRATION",
      standard_policy: policy
        ? { state: policy.state, outstanding_rulings: outstanding, in_force: inForce }
        : null,
      live_sales_region: liveRegion,
      upstream: { tax_region_id: taxRegionId, default_rate_percent: defaultRatePercent },
      open_carts: openCarts,
      orders,
      carts_would_fail: wouldFail,
      reason_code: reasonCode,
      detail,
    })
  }

  // ── The precision exposure ──────────────────────────────────────────────
  //
  // This is the other reason not to turn VAT on blind, and it is invisible from
  // the tax tables. apps/api/src/lib/ubid-ledger/allocation.ts:94 computes each
  // line as toMinor(subtotal) + toMinor(tax_total), and
  // apps/api/src/lib/ubid-ledger/money.ts throws MoneyPrecisionError on any
  // value carrying more precision than a centavo — by design. Upstream rounds
  // neither field: calculateTaxTotal is a plain `amount * rate / 100` and
  // BigNumber serialises the full-precision result. So a nonzero rate makes the
  // ledger throw on most orders. Loud, correct, and it stops payouts.
  const precision: PrecisionPreflight = {
    assessed: false,
    rate_bps: options.rate_bps ?? null,
    pricing_mode: options.pricing_mode ?? null,
    not_assessed_because: null,
    sampled: 0,
    unrepresentable: 0,
    sources: {},
    examples: [],
  }

  if (options.rate_bps === null || options.rate_bps === undefined) {
    precision.not_assessed_because =
      "no rate was supplied. The precision exposure depends entirely on the rate, and this tool " +
      "does not have one to assume: the rate is the owner's ruling. Re-run with --rate-bps <n> " +
      "--mode INCLUSIVE|EXCLUSIVE to see how many live prices would make ubid-ledger throw " +
      "MoneyPrecisionError at the rate being considered."
  } else if (!options.pricing_mode) {
    precision.not_assessed_because =
      "a rate was supplied but no pricing mode. INCLUSIVE and EXCLUSIVE are not two " +
      "presentations of one number — inclusive divides by (1 + rate) and produces a fractional " +
      "net as well as a fractional tax — so the answer differs and neither is assumed."
  } else {
    const affected = jurisdictions.filter((j) => j.carts_would_fail || j.standard_policy)
    const countries = affected.length
      ? affected.map((j) => j.jurisdiction.toLowerCase())
      : allJurisdictions.map((j) => j.toLowerCase())

    const collected: { amount_minor: number; source: string }[] = []
    for (const country of countries) {
      const sampled = await sampleTaxableAmounts(knex, country, sampleLimit)
      collected.push(...sampled.amounts)
      for (const [source, n] of Object.entries(sampled.sources)) {
        precision.sources[source] = (precision.sources[source] ?? 0) + n
      }
    }

    const verdicts = surveyRepresentability(
      collected.map((c) => c.amount_minor),
      options.rate_bps,
      options.pricing_mode
    )
    const bad = verdicts
      .map((v, i) => ({ v, source: collected[i]?.source ?? "unknown" }))
      .filter((entry) => !entry.v.representable)

    precision.assessed = true
    precision.sampled = collected.length
    precision.unrepresentable = bad.length
    precision.examples = bad.slice(0, 5).map((entry) => ({
      amount_minor: entry.v.amount_minor,
      source: entry.source,
    }))

    if (collected.length === 0) {
      precision.not_assessed_because =
        "no live prices could be sampled for the governed jurisdiction(s), so the count below is " +
        "0 of 0 and proves nothing. It is not evidence that the exposure is absent."
    } else if (bad.length > 0) {
      blockers.push(
        `ledger precision: ${bad.length} of ${collected.length} sampled live prices produce a ` +
          `sub-centavo VAT amount at ${options.rate_bps} bps ${options.pricing_mode}. ` +
          `apps/api/src/lib/ubid-ledger/allocation.ts calls toMinor() on upstream's un-rounded ` +
          `subtotal and tax_total and will throw MoneyPrecisionError for each — which stops ` +
          `payouts for those orders. First: ${bad[0].v.amount_minor} minor units ` +
          `(${bad[0].source}). Neither the ledger nor commission is modified by this lane.`
      )
    }
  }

  // All three, not any: a database with two of them applied is a database
  // somebody stopped halfway through, and reporting it as applied would hide
  // exactly the state this report exists to surface.
  const allApplied = migrations.every((m) => m.state === "APPLIED") && policyTablePresent
  const anyWouldFail = jurisdictions.some((j) => j.carts_would_fail)

  let verdict: PreflightVerdict
  if (!ledgerTablePresent) {
    verdict = "NOT_CHECKED"
  } else if (allApplied && !anyWouldFail) {
    verdict = "ALREADY_APPLIED"
  } else if (anyWouldFail) {
    verdict = "OUTAGE_IF_APPLIED"
  } else {
    verdict = "NO_OUTAGE"
  }

  return {
    server_now: new Date().toISOString(),
    policy_table_present: policyTablePresent,
    ledger_table_present: ledgerTablePresent,
    migrations,
    jurisdictions,
    precision,
    verdict,
    blockers,
    not_checked_because: ledgerTablePresent
      ? null
      : "ubid_migration does not exist, so applied cannot be told from withheld. Apply " +
        "ops/migrations/2026-12-25-ubid-migration-ledger.sql first; treat this exactly as you " +
        "would a failure.",
  }
}

const yesNo = (value: boolean): string => (value ? "yes" : "no")

/** The report as text, for an operator's terminal. */
export const renderPreflight = (report: PreflightReport): string => {
  const lines: string[] = []
  lines.push("uBid tax activation pre-flight")
  lines.push(`  read at ${report.server_now}. NOTHING WAS APPLIED.`)
  lines.push("")

  lines.push("Withheld migrations")
  for (const migration of report.migrations) {
    lines.push(`  ${migration.state ?? "NO LEDGER ROW"}  ${migration.filename}`)
    if (migration.note) lines.push(`      ${migration.note}`)
  }
  lines.push(`  ubid_tax_policy present: ${yesNo(report.policy_table_present)}`)
  lines.push("")

  lines.push("Jurisdictions that would be governed")
  if (report.jurisdictions.length === 0) {
    lines.push("  (none determined — see blockers)")
  }
  for (const j of report.jurisdictions) {
    lines.push(
      `  ${j.jurisdiction}  [${j.governance_source}]  carts would fail: ${yesNo(j.carts_would_fail)}` +
        (j.reason_code ? `  (${j.reason_code})` : "")
    )
    lines.push(
      `      sales region: ${
        j.live_sales_region
          ? `"${j.live_sales_region.name}" ${j.live_sales_region.currency_code}, automatic_taxes=${j.live_sales_region.automatic_taxes}`
          : "none — nobody is shopping in this country"
      }`
    )
    lines.push(
      `      open carts: ${j.open_carts ?? "not counted"}   orders: ${j.orders ?? "not counted"}`
    )
    lines.push(
      `      policy: ${
        j.standard_policy
          ? `${j.standard_policy.state}${j.standard_policy.in_force ? ", in force" : ", not in force"}`
          : "no row yet (the migration would create it UNRULED)"
      }`
    )
    lines.push(`      ${j.detail}`)
  }
  lines.push("")

  lines.push("Ledger precision (apps/api/src/lib/ubid-ledger/money.ts)")
  if (!report.precision.assessed) {
    lines.push("  NOT ASSESSED")
    lines.push(`      ${report.precision.not_assessed_because}`)
  } else {
    lines.push(
      `  at ${report.precision.rate_bps} bps ${report.precision.pricing_mode}: ` +
        `${report.precision.unrepresentable} of ${report.precision.sampled} sampled live prices ` +
        `would make toMinor() throw MoneyPrecisionError`
    )
    for (const [source, n] of Object.entries(report.precision.sources)) {
      lines.push(`      sampled ${n} from ${source}`)
    }
    for (const example of report.precision.examples) {
      lines.push(`      e.g. ${example.amount_minor} minor units (${example.source})`)
    }
    if (report.precision.not_assessed_because) {
      lines.push(`      ${report.precision.not_assessed_because}`)
    }
  }
  lines.push("")

  if (report.blockers.length > 0) {
    lines.push("Blockers")
    for (const blocker of report.blockers) lines.push(`  * ${blocker}`)
    lines.push("")
  }

  lines.push(`VERDICT: ${report.verdict}`)
  switch (report.verdict) {
    case "OUTAGE_IF_APPLIED":
      lines.push(
        "  Applying the withheld migrations on their own closes the jurisdictions marked above."
      )
      lines.push(
        "  Apply them together with a ruling instead: bun run ops/tax/activate.ts apply ..."
      )
      break
    case "ALREADY_APPLIED":
      lines.push("  The schema half is applied and no governed jurisdiction is refusing carts.")
      break
    case "NO_OUTAGE":
      lines.push("  No governed jurisdiction would start refusing carts.")
      break
    case "NOT_CHECKED":
      lines.push(`  ${report.not_checked_because}`)
      break
  }

  return lines.join("\n")
}
