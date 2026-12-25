/**
 * D-1 · What a Wanted post and a Wanted response are allowed to say.
 *
 * Validation lives here rather than in the routes for the reason the shipping
 * lane's `origin.ts` gives: a rule enforced on one entry point and not the other
 * is not a rule. The store route and any future importer or admin tool reach the
 * board through these functions, and the DDL refuses anything that still slips
 * past — two independent layers, neither trusting the other.
 */

import type {
  CreateWantedPostInput, CreateWantedResponseInput, NormalisedPost,
  NormalisedResponse, UpdateWantedResponseInput,
} from "./types"

/** Long enough for a real need, short enough that the board stays scannable. */
export const TITLE_MAX = 140
export const DESCRIPTION_MAX = 2000
export const MESSAGE_MAX = 2000
/** Past this a "want" is a procurement contract, not a marketplace post. */
export const QUANTITY_MAX = 10_000
/**
 * 🔑 The largest figure anyone may name, in minor units: ₱100,000,000,000.
 *
 * An upper bound is not tidiness. `bigint` tops out below what a JS number can
 * express, so an unbounded validator hands pg a value it refuses and the buyer
 * gets a 500; and above `Number.MAX_SAFE_INTEGER` the figure that reaches the
 * column is not the figure that was typed — 9007254740993 arriving as …992 is
 * the precise failure this lane's money rules exist to prevent.
 */
export const MINOR_UNITS_MAX = 10_000_000_000_000

/**
 * ⛔ Volume caps. Abuse on this board has no other remedy.
 *
 * These numbers are duplicated in ops/migrations/2026-12-25-ubid-wanted-moderation.sql,
 * which enforces them in triggers because a count cannot live in a CHECK. The
 * duplication is deliberate and tested: the unit suite walks past each cap
 * through this library and again through raw SQL, so the two layers cannot
 * drift apart in silence.
 */
export const MAX_OPEN_POSTS_PER_CUSTOMER = 10
export const MAX_POSTS_PER_HOUR_PER_CUSTOMER = 20
/**
 * Counted over ALL statuses, which is the fix: `ubid_wr_one_active_uk` bounds
 * only ACTIVE rows, so "respond → buyer declines → respond again" was unbounded
 * and every declined row stayed on the buyer's screen.
 */
export const MAX_RESPONSES_PER_SELLER_PER_POST = 3

export class WantedRejected extends Error {
  /** The fields a caller has to fix. Named, because "invalid" makes a buyer guess. */
  readonly fields: string[]

  constructor(reason: string, fields: string[] = []) {
    super(reason)
    this.name = "WantedRejected"
    this.fields = fields
  }
}

const text = (value: unknown): string | null => {
  if (typeof value !== "string") {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * 🔑 Money, in integer minor units.
 *
 * The one rule this function exists for: an ABSENT amount returns null, and a
 * supplied 0 is REFUSED rather than quietly stored. Those are different claims —
 * "I did not say what I will pay" and "I will pay nothing" — and a validator
 * that coalesces the second into the first (or the first into the second) makes
 * the board unreadable for the seller who has to decide whether to reply.
 *
 * A fractional value is refused outright instead of being rounded: 1999.5
 * centavos is not a figure anyone can charge, and rounding it would invent a
 * price the buyer never typed.
 */
export const minorUnits = (value: unknown, field: string): number | null => {
  if (value === undefined || value === null || value === "") {
    return null
  }
  const n = typeof value === "string" ? Number(value.trim()) : value
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new WantedRejected(`${field} must be a whole number of minor units`, [field])
  }
  if (!Number.isSafeInteger(n)) {
    // `Number.isInteger` is the wrong test: 1e300 and 2**63 are integers that
    // pg cannot store, and 9007199254740993 is an integer that arrives here as
    // 9007199254740992 — a price nobody typed.
    throw new WantedRejected(
      `${field} must be an integer number of minor units — ${n} is not a chargeable amount`,
      [field]
    )
  }
  if (n > MINOR_UNITS_MAX) {
    throw new WantedRejected(
      `${field} must not exceed ${MINOR_UNITS_MAX} minor units`,
      [field]
    )
  }
  if (n === 0) {
    throw new WantedRejected(
      `${field} of 0 is not "no amount" — omit the field entirely to leave it unstated`,
      [field]
    )
  }
  if (n < 0) {
    throw new WantedRejected(`${field} must be greater than zero`, [field])
  }
  return n
}

const currency = (value: unknown, field: string): string | null => {
  const raw = text(value)
  if (!raw) {
    return null
  }
  const code = raw.toLowerCase()
  if (!/^[a-z]{3}$/.test(code)) {
    throw new WantedRejected(`${field} must be a three-letter currency code`, [field])
  }
  return code
}

/**
 * An amount and its currency travel together or not at all.
 *
 * Returning the pair rather than two values keeps the caller from assembling a
 * half of it, which is the state the CHECK constraint refuses.
 */
const money = (
  amount: unknown,
  code: unknown,
  amountField: string,
  codeField: string
): { amount: number | null; code: string | null } => {
  const value = minorUnits(amount, amountField)
  const currencyCode = currency(code, codeField)
  if (value !== null && currencyCode === null) {
    throw new WantedRejected(
      `${codeField} is required alongside ${amountField} — an amount without a currency is not a price`,
      [codeField]
    )
  }
  if (value === null && currencyCode !== null) {
    throw new WantedRejected(
      `${amountField} is required alongside ${codeField} — a currency with no amount renders as an empty figure`,
      [amountField]
    )
  }
  return { amount: value, code: currencyCode }
}

/**
 * A count of things, bounded at both ends.
 *
 * `Number(value)` is not used, because it turns `true` into 1 and `[7]` into 7 —
 * a quantity the caller never sent. A non-number is refused rather than read as
 * a number, which is the rule `minorUnits` already follows.
 */
const countOf = (value: unknown, field: string): number => {
  const n = typeof value === "string" ? Number(value.trim()) : value
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new WantedRejected(`${field} must be a whole number of 1 or more`, [field])
  }
  if (n > QUANTITY_MAX) {
    throw new WantedRejected(`${field} must not exceed ${QUANTITY_MAX}`, [field])
  }
  return n
}

const quantityOf = (value: unknown): number => {
  if (value === undefined || value === null || value === "") {
    return 1
  }
  return countOf(value, "quantity")
}

/** Validate and normalise a new post. Throws `WantedRejected`, never returns half a post. */
export const validatePost = (input: CreateWantedPostInput): NormalisedPost => {
  const title = text(input.title)
  if (!title) {
    throw new WantedRejected("title is required — a post with no title is a blank card", ["title"])
  }
  if (title.length > TITLE_MAX) {
    throw new WantedRejected(`title must be at most ${TITLE_MAX} characters`, ["title"])
  }

  const description = text(input.description)
  if (description && description.length > DESCRIPTION_MAX) {
    throw new WantedRejected(
      `description must be at most ${DESCRIPTION_MAX} characters`,
      ["description"]
    )
  }

  const budget = money(
    input.budget_amount_minor,
    input.budget_currency_code,
    "budget_amount_minor",
    "budget_currency_code"
  )

  return {
    title,
    description,
    category_id: text(input.category_id),
    department_id: text(input.department_id),
    budget_amount_minor: budget.amount,
    budget_currency_code: budget.code,
    quantity: quantityOf(input.quantity),
  }
}

/**
 * Validate and normalise a seller's response.
 *
 * The substance rule is restated here as well as in DDL: a reply with neither
 * words nor a price is noise on a board that has no moderation behind it yet.
 */
export const validateResponse = (
  input: CreateWantedResponseInput | UpdateWantedResponseInput
): NormalisedResponse => {
  const message = text(input.message)
  if (message && message.length > MESSAGE_MAX) {
    throw new WantedRejected(`message must be at most ${MESSAGE_MAX} characters`, ["message"])
  }

  const offered = money(
    input.offered_amount_minor,
    input.offered_currency_code,
    "offered_amount_minor",
    "offered_currency_code"
  )

  if (!message && offered.amount === null) {
    throw new WantedRejected(
      "a response needs a message or a price — an empty reply tells the buyer nothing",
      ["message", "offered_amount_minor"]
    )
  }

  const givenQuantity: unknown = input.available_quantity
  const available: number | null =
    givenQuantity === undefined || givenQuantity === null || givenQuantity === ""
      ? null
      : countOf(givenQuantity, "available_quantity")

  return {
    message,
    offer_id: text(input.offer_id),
    variant_id: text(input.variant_id),
    offered_amount_minor: offered.amount,
    offered_currency_code: offered.code,
    available_quantity: available,
  }
}
