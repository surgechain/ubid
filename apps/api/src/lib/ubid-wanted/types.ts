/**
 * D-1 · Wanted — shared types.
 *
 * Money is integer minor units throughout. An optional amount is
 * `number | null`, never `number | undefined | 0`: the schema refuses 0 and the
 * distinction between "no budget" and "a budget of nothing" is the whole point.
 */

/**
 * REMOVED is an operator takedown (see the moderation migration). It is not a
 * transition any buyer or seller can write, and it is terminal: every buyer
 * write carries `status = 'OPEN'`, so a removed post cannot be reopened.
 */
export type WantedPostStatus = "OPEN" | "CLOSED" | "FULFILLED" | "REMOVED"

/**
 * WITHDRAWN is the seller retracting; ACCEPTED and DECLINED are the buyer
 * answering. One writer per transition, which is why they are not one enum
 * value called "closed".
 */
export type WantedResponseStatus =
  | "ACTIVE" | "WITHDRAWN" | "ACCEPTED" | "DECLINED"
  /** An operator takedown. Hidden from the buyer's read, as WITHDRAWN is. */
  | "REMOVED"

/**
 * The narrow slice of a Knex connection this lane uses — the same shape the
 * shipping lane declares, so new code can take a connection without widening to
 * `any` and the database-backed suites can pass a plain `pg` wrapper.
 */
export interface SqlRunner {
  raw<R = Record<string, unknown>>(
    sql: string,
    bindings?: Record<string, unknown>
  ): Promise<{ rows: R[] }>
}

/** A post as the table holds it. */
export interface WantedPostRow {
  id: string
  customer_id: string
  title: string
  description: string | null
  category_id: string | null
  department_id: string | null
  budget_amount_minor: string | number | null
  budget_currency_code: string | null
  quantity: number
  status: WantedPostStatus
  closed_at: Date | string | null
  removed_at: Date | string | null
  removed_reason: string | null
  created_at: Date | string
  updated_at: Date | string
}

/** A response as the table holds it. */
export interface WantedResponseRow {
  id: string
  post_id: string
  seller_id: string
  message: string | null
  offer_id: string | null
  variant_id: string | null
  offered_amount_minor: string | number | null
  offered_currency_code: string | null
  available_quantity: number | null
  status: WantedResponseStatus
  withdrawn_at: Date | string | null
  answered_at: Date | string | null
  removed_at: Date | string | null
  removed_reason: string | null
  created_at: Date | string
  updated_at: Date | string
}

/**
 * A post as a SELLER is allowed to see it.
 *
 * `customer_id` is absent by construction, not by omission at render time: the
 * browse query names its columns and that column is not among them. A seller
 * who knew the buyer's customer id could take the conversation off uBid, and
 * the board would stop producing the one thing it exists to produce.
 */
export interface WantedPostPublicView {
  id: string
  title: string
  description: string | null
  category_id: string | null
  department_id: string | null
  budget_amount_minor: number | null
  budget_currency_code: string | null
  quantity: number
  status: WantedPostStatus
  created_at: Date | string
  /**
   * Whether THIS seller already has a live response. Derived from a join scoped
   * to the asking seller, so it reveals only their own row.
   *
   * 🔒 There is no sibling field for how many OTHER sellers responded. See the
   * competitor-visibility ruling in the migration header: a count is auction
   * information even when the prices behind it are hidden.
   */
  you_responded: boolean
}

export interface CreateWantedPostInput {
  title: string
  description?: string | null
  category_id?: string | null
  department_id?: string | null
  budget_amount_minor?: number | null
  budget_currency_code?: string | null
  quantity?: number | null
}

export type UpdateWantedPostInput = Partial<CreateWantedPostInput>

export interface CreateWantedResponseInput {
  message?: string | null
  offer_id?: string | null
  variant_id?: string | null
  offered_amount_minor?: number | null
  offered_currency_code?: string | null
  available_quantity?: number | null
}

export type UpdateWantedResponseInput = CreateWantedResponseInput

/** A normalised, schema-satisfying post payload. Produced only by `validate`. */
export interface NormalisedPost {
  title: string
  description: string | null
  category_id: string | null
  department_id: string | null
  budget_amount_minor: number | null
  budget_currency_code: string | null
  quantity: number
}

/** A normalised, schema-satisfying response payload. */
export interface NormalisedResponse {
  message: string | null
  offer_id: string | null
  variant_id: string | null
  offered_amount_minor: number | null
  offered_currency_code: string | null
  available_quantity: number | null
}
