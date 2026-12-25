/**
 * The parameters of a ruling, and the refusal of anything less than all of them.
 *
 * ⛔ NO DEFAULT IS DEFINED IN THIS FILE. Not a rate, not a pricing mode, not a
 * registration status, not a TIN. Every field is required and every field is
 * read from what the caller passed; an absent field is a refusal, never a
 * fallback. That is the single property this module exists to hold, because the
 * one thing worse than refusing to charge VAT is charging a rate nobody ruled.
 *
 * It is shared by the two surfaces that can activate a policy — the CLI in
 * ops/tax/ and POST /admin/ubid/tax/policies — so that "incomplete" means the
 * same thing in both, and so neither can grow a convenience default the other
 * does not have. `ops/migrations/2026-12-25-ubid-tax-activation.sql` makes the
 * same refusals a third time in SQL, for an operator running psql directly.
 * Three statements of one rule is the intent: a jurisdiction can be governed
 * through any of these doors and each must be shut.
 *
 * The placeholder sentinel is the other half. A parameter left as `__RULE_ME__`
 * is refused by name, because a runbook pasted with its example values intact
 * is the realistic way a placeholder reaches production.
 */

import { TaxRefusal } from "./errors"
import type {
  PricingMode,
  RegistrationState,
  StatutoryTaxpayer,
  TaxScope,
} from "./types"

/**
 * The text a parameter carries until the owner replaces it. Matched
 * case-insensitively and after trimming, because the realistic failure is a
 * copy-paste, not an attack.
 */
export const RULING_PLACEHOLDER = "__RULE_ME__"

/** The upper bound on a rate. 100%. A rate above it is a typo, not a policy. */
export const MAX_RATE_BPS = 10_000

export interface RulingInput {
  jurisdiction: string
  scope: TaxScope
  rate_bps: number
  pricing_mode: PricingMode
  statutory_taxpayer: StatutoryTaxpayer
  registration_state: Exclude<RegistrationState, "UNKNOWN">
  tin: string
  ruling_ref: string
  ruled_by: string
  tax_rate_id: string
  tax_rate_code: string
  tax_rate_name: string
}

/** The parameter names, in the order a runbook lists them. */
export const RULING_FIELDS: readonly (keyof RulingInput)[] = [
  "jurisdiction",
  "scope",
  "rate_bps",
  "pricing_mode",
  "statutory_taxpayer",
  "registration_state",
  "tin",
  "ruling_ref",
  "ruled_by",
  "tax_rate_id",
  "tax_rate_code",
  "tax_rate_name",
]

export class RulingIncomplete extends TaxRefusal {
  readonly problems: string[]
  constructor(problems: string[]) {
    super(
      "RulingIncomplete",
      "TAX_RULING_INCOMPLETE",
      `refusing to record a ruling: ${problems.length} parameter(s) are missing, ` +
        `placeholder or invalid — ${problems.join("; ")}. ` +
        `Nothing is defaulted here: a rate, a pricing mode, a TIN and a registration ` +
        `status that were not supplied are not values this system will invent.`
    )
    this.problems = problems
  }
}

const text = (value: unknown): string | null => {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (trimmed.toUpperCase() === RULING_PLACEHOLDER) return null
  return trimmed
}

/** True when the value is present but is still the sentinel — reported by name. */
const isPlaceholder = (value: unknown): boolean =>
  typeof value === "string" && value.trim().toUpperCase() === RULING_PLACEHOLDER

const enumField = <T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
  why: string,
  problems: string[]
): T | null => {
  if (isPlaceholder(value)) {
    problems.push(`${field} is still the placeholder ${RULING_PLACEHOLDER}`)
    return null
  }
  const raw = text(value)
  if (raw === null) {
    problems.push(`${field} is missing — ${why}`)
    return null
  }
  const upper = raw.toUpperCase() as T
  if (!allowed.includes(upper)) {
    problems.push(`${field} must be one of ${allowed.join(", ")}, received '${raw}'`)
    return null
  }
  return upper
}

const stringField = (
  value: unknown,
  field: string,
  why: string,
  problems: string[]
): string | null => {
  if (isPlaceholder(value)) {
    problems.push(`${field} is still the placeholder ${RULING_PLACEHOLDER}`)
    return null
  }
  const raw = text(value)
  if (raw === null) problems.push(`${field} is missing — ${why}`)
  return raw
}

/**
 * The rate, and the one place in uBid that turns a caller's value into basis
 * points.
 *
 * It accepts ONLY an integer number of basis points, as an integer or as a
 * string of digits. It does not accept "12", "12%" or 0.12 as a percentage,
 * because a percentage and a basis-point figure differ by a factor of a hundred
 * and a system that guesses which one it was handed will one day guess wrong on
 * a live rate. There is no inference and no rounding: a tax RATE is not an
 * amount, and rounding it changes the rate itself.
 *
 * Zero is accepted — a ruled zero is a real ruling, and the distinction between
 * it and an unruled zero is the whole point of this lane — but it must be
 * passed explicitly, and `rate_bps` being absent is never read as zero.
 */
const rateField = (value: unknown, problems: string[]): number | null => {
  if (isPlaceholder(value)) {
    problems.push(
      `rate_bps is still the placeholder ${RULING_PLACEHOLDER}. The rate is the owner's ruling and is never supplied by this system.`
    )
    return null
  }
  if (value === null || value === undefined || value === "") {
    problems.push(
      "rate_bps is missing. It is integer BASIS POINTS, not a percentage: a 12% rate is 1200. A zero rate is a ruling and must be passed explicitly; an absent rate is not read as zero."
    )
    return null
  }
  if (typeof value !== "number" && typeof value !== "string") {
    problems.push(`rate_bps must be an integer number of basis points, received ${typeof value}`)
    return null
  }
  const raw = String(value).trim()
  if (!/^\d+$/.test(raw)) {
    problems.push(
      `rate_bps must be a whole number of basis points with no decimal point and no percent sign, received '${raw}'. uBid holds the ruled rate as an integer and will not round a tax RATE.`
    )
    return null
  }
  const bps = Number(raw)
  if (!Number.isSafeInteger(bps) || bps > MAX_RATE_BPS) {
    problems.push(`rate_bps ${raw} is above ${MAX_RATE_BPS} (100%), which is a typo rather than a rate`)
    return null
  }
  return bps
}

/**
 * Validate a caller's parameters into a ruling, or collect every problem.
 *
 * Every problem is collected rather than the first one thrown, because an
 * operator who has to discover twelve missing parameters one HTTP round-trip at
 * a time will start reaching for psql, which is the surface with the fewest
 * checks.
 */
export const parseRuling = (
  input: Record<string, unknown>
): { ruling: RulingInput } | { problems: string[] } => {
  const problems: string[] = []

  const jurisdictionRaw = stringField(
    input.jurisdiction,
    "jurisdiction",
    "the ISO-3166 alpha-2 country code of the jurisdiction being ruled, e.g. PH",
    problems
  )
  const jurisdiction = jurisdictionRaw?.toUpperCase() ?? null
  if (jurisdiction !== null && !/^[A-Z]{2}$/.test(jurisdiction)) {
    problems.push(
      `jurisdiction must be a two-letter ISO-3166 alpha-2 code, received '${jurisdictionRaw}'`
    )
  }

  const scope = enumField<TaxScope>(
    input.scope,
    ["STANDARD", "ZERO_RATED", "EXEMPT"],
    "scope",
    "which of the three scopes is being ruled. Which GOODS fall in each scope is a separate ruling this does not make.",
    problems
  )

  const rate_bps = rateField(input.rate_bps, problems)

  const pricing_mode = enumField<PricingMode>(
    input.pricing_mode,
    ["INCLUSIVE", "EXCLUSIVE"],
    "pricing_mode",
    "whether the displayed price already contains the VAT. INCLUSIVE makes item.subtotal the NET amount, which shrinks every commission base by 1/(1+rate) with no change to the commission module (packages/core/src/modules/commission/service.ts:211). There is no default.",
    problems
  )

  const statutory_taxpayer = enumField<StatutoryTaxpayer>(
    input.statutory_taxpayer,
    ["MARKETPLACE", "SELLER"],
    "statutory_taxpayer",
    "who remits. On a marketplace this is not obvious and it changes who the invoice is issued by.",
    problems
  )

  const registration_state = enumField<Exclude<RegistrationState, "UNKNOWN">>(
    input.registration_state,
    ["VAT_REGISTERED", "NON_VAT", "NOT_REGISTERED"],
    "registration_state",
    "the VAT registration status. UNKNOWN is not an activation — it is the absence of this ruling.",
    problems
  )

  const tin = stringField(input.tin, "tin", "a VAT charge is issued under a TIN", problems)
  const ruling_ref = stringField(
    input.ruling_ref,
    "ruling_ref",
    "the authority the rate is taken from. A rate with no cited authority is a guess with a confident face.",
    problems
  )
  const ruled_by = stringField(
    input.ruled_by,
    "ruled_by",
    "who made the decision. A ruling with no author is hearsay.",
    problems
  )
  const tax_rate_id = stringField(
    input.tax_rate_id,
    "tax_rate_id",
    "the id of the upstream tax_rate row the activation creates or reuses",
    problems
  )
  const tax_rate_code = stringField(input.tax_rate_code, "tax_rate_code", "e.g. PH_VAT", problems)
  const tax_rate_name = stringField(
    input.tax_rate_name,
    "tax_rate_name",
    "the name shown on the rate, e.g. 'Philippine VAT'",
    problems
  )

  // Definitional rather than a ruling, and refused here as well as by
  // ubid_tp_zero_rated_is_zero_ck so the message says why rather than "check
  // constraint violated".
  if (rate_bps !== null && rate_bps > 0 && (scope === "ZERO_RATED" || scope === "EXEMPT")) {
    problems.push(
      `scope ${scope} is zero by definition and cannot carry a rate of ${rate_bps} bps. Which supplies fall in that scope is the ruling; the rate inside it is not.`
    )
  }

  // Not a rate decision — a consistency one. Charging VAT while recording that
  // the taxpayer is not VAT-registered is a contradiction the mechanism will
  // not resolve on the owner's behalf; see activationBlockers in ./invariants.ts,
  // which refuses the same shape at activation time.
  if (
    rate_bps !== null &&
    rate_bps > 0 &&
    (registration_state === "NOT_REGISTERED" || registration_state === "NON_VAT")
  ) {
    problems.push(
      `registration_state is ${registration_state} but the rate is ${rate_bps} bps. ` +
        (registration_state === "NON_VAT"
          ? "A non-VAT taxpayer charges percentage tax, not VAT."
          : "Charging VAT without registration is a ruling this mechanism will not make for you.")
    )
  }

  // An id with a quote in it would be an injection on the psql path, where the
  // parameters are substituted as literals rather than bound. The plan builder
  // refuses them too; refusing here means the API and the CLI agree.
  for (const [field, value] of [
    ["tax_rate_id", tax_rate_id],
    ["jurisdiction", jurisdiction],
  ] as const) {
    if (value !== null && !/^[A-Za-z0-9_.:-]+$/.test(value)) {
      problems.push(
        `${field} may contain only letters, digits and _ . : - — it is substituted into SQL as a literal on the psql path`
      )
    }
  }

  if (problems.length > 0) return { problems }

  return {
    ruling: {
      jurisdiction: jurisdiction as string,
      scope: scope as TaxScope,
      rate_bps: rate_bps as number,
      pricing_mode: pricing_mode as PricingMode,
      statutory_taxpayer: statutory_taxpayer as StatutoryTaxpayer,
      registration_state: registration_state as Exclude<RegistrationState, "UNKNOWN">,
      tin: tin as string,
      ruling_ref: ruling_ref as string,
      ruled_by: ruled_by as string,
      tax_rate_id: tax_rate_id as string,
      tax_rate_code: tax_rate_code as string,
      tax_rate_name: tax_rate_name as string,
    },
  }
}

/** The same thing, as a throw, for callers that want one refusal object. */
export const assertRulingComplete = (input: Record<string, unknown>): RulingInput => {
  const result = parseRuling(input)
  if ("problems" in result) throw new RulingIncomplete(result.problems)
  return result.ruling
}

/**
 * The upstream `tax_rate.rate` for a ruled rate, as a decimal percentage
 * string. Derived, never passed: two parameters for one number is how a ruling
 * and an invoice come to disagree.
 *
 * Produced as a STRING rather than a float so no IEEE-754 value holds the rate
 * on its way into the database. `tax_rate.rate` is a 4-byte `real` upstream,
 * which is why the governance triggers compare `rate::numeric * 100` against
 * the ruled integer rather than comparing floats.
 */
export const ratePercentOf = (rateBps: number): string => {
  const whole = Math.trunc(rateBps / 100)
  const fraction = Math.abs(rateBps % 100)
  return fraction === 0
    ? String(whole)
    : `${whole}.${String(fraction).padStart(2, "0").replace(/0$/, "")}`
}
