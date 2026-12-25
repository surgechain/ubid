/**
 * D-1 · Persistence for Wanted posts and seller responses.
 *
 * 🔒 Every function takes an explicit owner — `customer_id` for a buyer,
 * `seller_id` for a seller — and scopes on it IN THE WHERE CLAUSE. That is
 * deliberate, and it is the same discipline the shipping lane's repo header
 * records: the payments lane found a case where a seller could write a mandate
 * on another seller's listing because the check lived in the caller rather than
 * in the query. A check in the handler is a check the next handler forgets; a
 * check in the predicate cannot be forgotten, only deleted.
 *
 * The consequence the routes depend on: another owner's row is NOT FOUND, not
 * forbidden. These functions return null rather than throwing, because a 404 is
 * also the honest answer — a buyer has no business learning that a post id
 * belonging to someone else exists.
 *
 * 🔒 Competitor visibility (see the migration header for the full ruling): a
 * seller reads their OWN response and nothing else. There is no function in this
 * file that returns another seller's response, and no function that counts
 * responses for a seller — not even an anonymous total. The buyer-facing read
 * (`responsesForBuyer`) is the only one that returns more than one seller's
 * rows, and it is scoped to the buyer who owns the post.
 */

import crypto from "crypto"

import { validatePost, validateResponse, WantedRejected } from "./validate"
import type {
  CreateWantedPostInput, CreateWantedResponseInput, SqlRunner,
  UpdateWantedPostInput, UpdateWantedResponseInput, WantedPostPublicView,
  WantedPostRow, WantedResponseRow,
} from "./types"

export const newPostId = () => `ubwp_${crypto.randomBytes(12).toString("hex")}`
export const newResponseId = () => `ubwr_${crypto.randomBytes(12).toString("hex")}`

/** Raised when the board already holds the row the caller is trying to add. */
export class WantedConflict extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = "WantedConflict"
  }
}

/** Postgres unique-violation. A duplicate must collide, not create a twin. */
const isUniqueViolation = (e: unknown): boolean =>
  typeof e === "object" && e !== null && (e as { code?: string }).code === "23505"

/** bigint arrives from pg as a string. Minor units are integers, so make them one. */
const asMinor = (value: string | number | null): number | null =>
  value === null || value === undefined ? null : Number(value)

const PUBLIC_POST_COLUMNS = `
  p.id, p.title, p.description, p.category_id, p.department_id,
  p.budget_amount_minor, p.budget_currency_code, p.quantity, p.status, p.created_at`

/* ── taxonomy ───────────────────────────────────────────────────────────── */

/**
 * Resolve the optional category/department a buyer attached to a post.
 *
 * Two rules, both borrowed from ADR-003's import mapping for the same reasons:
 *
 * 1. A post can never name a category that does not exist, is soft-deleted,
 *    is inactive or is internal. A dangling id would put the post on a browse
 *    page nobody can reach, which reads to the buyer as silence.
 * 2. `department_id` is DERIVED from the category's root ancestor. A client
 *    cannot supply a department that contradicts the category it also supplied,
 *    because the contradiction is refused rather than silently resolved — two
 *    independently-writable fields describing one fact always drift.
 *
 * A department on its own is allowed: "something in Mobile & Gadgets" is a real
 * want. It must then actually be a root category.
 */
export const resolveTaxonomy = async (
  sql: SqlRunner,
  input: { category_id: string | null; department_id: string | null }
): Promise<{ category_id: string | null; department_id: string | null }> => {
  const { category_id, department_id } = input

  if (!category_id && !department_id) {
    return { category_id: null, department_id: null }
  }

  if (category_id) {
    const { rows } = await sql.raw<{ root_id: string }>(
      `WITH RECURSIVE ancestry AS (
         SELECT id, parent_category_id
           FROM product_category
          WHERE id = :c AND deleted_at IS NULL
            AND is_active = true AND is_internal = false
         UNION ALL
         SELECT parent.id, parent.parent_category_id
           FROM product_category parent
           JOIN ancestry child ON child.parent_category_id = parent.id
          WHERE parent.deleted_at IS NULL
       )
       SELECT id AS root_id FROM ancestry WHERE parent_category_id IS NULL LIMIT 1`,
      { c: category_id }
    )
    const root = rows[0]?.root_id ?? null
    if (!root) {
      throw new WantedRejected(
        "category_id does not name a browsable uBid category", ["category_id"]
      )
    }
    if (department_id && department_id !== root) {
      throw new WantedRejected(
        `department_id ${department_id} is not the department of category ${category_id} — ` +
          `omit it and it is derived`,
        ["department_id"]
      )
    }
    return { category_id, department_id: root }
  }

  const { rows } = await sql.raw<{ id: string }>(
    `SELECT id FROM product_category
      WHERE id = :d AND parent_category_id IS NULL AND deleted_at IS NULL
        AND is_active = true AND is_internal = false`,
    { d: department_id }
  )
  if (!rows[0]) {
    throw new WantedRejected(
      "department_id must name a top-level uBid department", ["department_id"]
    )
  }
  return { category_id: null, department_id: rows[0].id }
}

/* ── the buyer's own board ──────────────────────────────────────────────── */

export const createPost = async (
  sql: SqlRunner,
  customer_id: string,
  input: CreateWantedPostInput
): Promise<WantedPostRow> => {
  if (!customer_id?.trim()) {
    // Refused in the layer that owns the grain rather than trusted to every
    // caller: an unowned post is a post every buyer's scoped query would miss
    // and no buyer could ever close.
    throw new WantedRejected("customer_id is required to post a want", ["customer_id"])
  }
  const post = validatePost(input)
  const taxonomy = await resolveTaxonomy(sql, {
    category_id: post.category_id,
    department_id: post.department_id,
  })

  const { rows } = await sql.raw<WantedPostRow>(
    `INSERT INTO ubid_wanted_post
       (id, customer_id, title, description, category_id, department_id,
        budget_amount_minor, budget_currency_code, quantity)
     VALUES (:id, :c, :title, :descr, :cat, :dept, :amount, :currency, :qty)
     RETURNING *`,
    {
      id: newPostId(), c: customer_id.trim(), title: post.title,
      descr: post.description, cat: taxonomy.category_id, dept: taxonomy.department_id,
      // 🔑 null, never 0. `validatePost` has already refused a supplied 0, and
      // this is the other half: an omitted budget reaches the column as NULL.
      amount: post.budget_amount_minor, currency: post.budget_currency_code,
      qty: post.quantity,
    }
  )
  return rows[0]
}

/** The buyer's own posts. Scoped in SQL — there is no "all posts" read here. */
export const listPostsForCustomer = async (
  sql: SqlRunner,
  customer_id: string,
  opts: { status?: string | null; limit?: number } = {}
): Promise<WantedPostRow[]> => {
  if (!customer_id?.trim()) {
    return []
  }
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200)
  const { rows } = await sql.raw<WantedPostRow>(
    `SELECT * FROM ubid_wanted_post
      WHERE customer_id = :c
        AND (:status::text IS NULL OR status = :status)
      ORDER BY created_at DESC
      LIMIT :limit`,
    { c: customer_id.trim(), status: opts.status ?? null, limit }
  )
  return rows
}

/** Scoped read. Another buyer's post is not found, not forbidden. */
export const postForCustomer = async (
  sql: SqlRunner,
  customer_id: string,
  id: string
): Promise<WantedPostRow | null> => {
  if (!customer_id?.trim() || !id) {
    return null
  }
  const { rows } = await sql.raw<WantedPostRow>(
    `SELECT * FROM ubid_wanted_post WHERE id = :id AND customer_id = :c`,
    { id, c: customer_id.trim() }
  )
  return rows[0] ?? null
}

/**
 * Scoped edit.
 *
 * Only an OPEN post is editable: rewriting a closed post would change what the
 * sellers who already replied were answering, and the board's supply
 * intelligence would describe a want nobody actually posted.
 */
export const updatePostForCustomer = async (
  sql: SqlRunner,
  customer_id: string,
  id: string,
  patch: UpdateWantedPostInput
): Promise<WantedPostRow | null> => {
  const current = await postForCustomer(sql, customer_id, id)
  if (!current || current.status !== "OPEN") {
    return null
  }

  const merged = validatePost({
    title: patch.title ?? current.title,
    description: patch.description !== undefined ? patch.description : current.description,
    category_id: patch.category_id !== undefined ? patch.category_id : current.category_id,
    department_id:
      patch.department_id !== undefined
        ? patch.department_id
        // The stored department is already derived, so re-deriving it from an
        // unchanged category must not look like a contradiction.
        : patch.category_id !== undefined
          ? null
          : current.department_id,
    budget_amount_minor:
      patch.budget_amount_minor !== undefined
        ? patch.budget_amount_minor
        : asMinor(current.budget_amount_minor),
    budget_currency_code:
      patch.budget_currency_code !== undefined
        ? patch.budget_currency_code
        : current.budget_currency_code,
    quantity: patch.quantity ?? current.quantity,
  })
  const taxonomy = await resolveTaxonomy(sql, {
    category_id: merged.category_id,
    department_id: merged.department_id,
  })

  const { rows } = await sql.raw<WantedPostRow>(
    `UPDATE ubid_wanted_post
        SET title = :title, description = :descr, category_id = :cat,
            department_id = :dept, budget_amount_minor = :amount,
            budget_currency_code = :currency, quantity = :qty, updated_at = now()
      WHERE id = :id AND customer_id = :c AND status = 'OPEN'
      RETURNING *`,
    {
      id, c: customer_id.trim(), title: merged.title, descr: merged.description,
      cat: taxonomy.category_id, dept: taxonomy.department_id,
      amount: merged.budget_amount_minor, currency: merged.budget_currency_code,
      qty: merged.quantity,
    }
  )
  return rows[0] ?? null
}

/**
 * Close a post.
 *
 * FULFILLED and CLOSED are both terminal, and both are the buyer's to choose:
 * FULFILLED is the success metric D-1 is judged on, and only the buyer knows
 * whether the want was actually met. A seller cannot set either.
 */
export const closePostForCustomer = async (
  sql: SqlRunner,
  customer_id: string,
  id: string,
  outcome: "CLOSED" | "FULFILLED" = "CLOSED"
): Promise<WantedPostRow | null> => {
  if (!customer_id?.trim() || !id) {
    return null
  }
  if (outcome !== "CLOSED" && outcome !== "FULFILLED") {
    throw new WantedRejected("outcome must be CLOSED or FULFILLED", ["outcome"])
  }
  const { rows } = await sql.raw<WantedPostRow>(
    `UPDATE ubid_wanted_post
        SET status = :outcome, closed_at = now(), updated_at = now()
      WHERE id = :id AND customer_id = :c AND status = 'OPEN'
      RETURNING *`,
    { id, c: customer_id.trim(), outcome }
  )
  return rows[0] ?? null
}

/**
 * Every response to one of the buyer's OWN posts.
 *
 * The ownership predicate is the join: `p.customer_id = :c`. A buyer asking for
 * another buyer's post id gets an empty list, because the post the responses
 * hang off is not in their scope — there is no second check to forget.
 */
export const responsesForBuyer = async (
  sql: SqlRunner,
  customer_id: string,
  post_id: string
): Promise<WantedResponseRow[]> => {
  if (!customer_id?.trim() || !post_id) {
    return []
  }
  const { rows } = await sql.raw<WantedResponseRow>(
    `SELECT r.*
       FROM ubid_wanted_response r
       JOIN ubid_wanted_post p ON p.id = r.post_id AND p.customer_id = :c
      WHERE r.post_id = :p AND r.status <> 'WITHDRAWN'
      ORDER BY r.created_at ASC`,
    { c: customer_id.trim(), p: post_id }
  )
  return rows
}

/**
 * The buyer's answer to one response.
 *
 * Scoped through the post, so a buyer can only answer a response addressed to
 * them. `status = 'ACTIVE'` in the predicate makes answering a withdrawn or
 * already-answered response a no-op rather than a silent overwrite.
 */
export const answerResponseForBuyer = async (
  sql: SqlRunner,
  customer_id: string,
  response_id: string,
  answer: "ACCEPTED" | "DECLINED"
): Promise<WantedResponseRow | null> => {
  if (!customer_id?.trim() || !response_id) {
    return null
  }
  if (answer !== "ACCEPTED" && answer !== "DECLINED") {
    throw new WantedRejected("answer must be ACCEPTED or DECLINED", ["answer"])
  }
  const { rows } = await sql.raw<WantedResponseRow>(
    `UPDATE ubid_wanted_response r
        SET status = :answer, answered_at = now(), updated_at = now()
       FROM ubid_wanted_post p
      WHERE r.id = :id AND r.status = 'ACTIVE'
        AND p.id = r.post_id AND p.customer_id = :c
      RETURNING r.*`,
    { id: response_id, c: customer_id.trim(), answer }
  )
  return rows[0] ?? null
}

/* ── the seller's side ──────────────────────────────────────────────────── */

/**
 * The open board, as a seller may see it.
 *
 * 🔒 Two things this query does NOT select, by construction rather than by
 * trimming the result afterwards:
 *
 *   * `p.customer_id` — a seller who learns the buyer's id can take the
 *     conversation off uBid, and the board stops producing the demand signal it
 *     exists for;
 *   * anything about another seller's response. `you_responded` is an EXISTS
 *     over rows already filtered to `seller_id = :s`, so the only response this
 *     seller can observe through this door is their own.
 */
export const browseOpenPosts = async (
  sql: SqlRunner,
  seller_id: string,
  filters: {
    department_id?: string | null
    category_id?: string | null
    currency_code?: string | null
    limit?: number
  } = {}
): Promise<WantedPostPublicView[]> => {
  if (!seller_id?.trim()) {
    // Not a widened read. An unidentified caller gets nothing, for the reason
    // `shippabilitySummary` refuses an empty seller id.
    throw new WantedRejected("seller_id is required to browse the Wanted board", ["seller_id"])
  }
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200)
  const { rows } = await sql.raw<WantedPostRow & { you_responded: boolean }>(
    `SELECT ${PUBLIC_POST_COLUMNS},
            EXISTS (
              SELECT 1 FROM ubid_wanted_response mine
               WHERE mine.post_id = p.id AND mine.seller_id = :s
                 AND mine.status = 'ACTIVE'
            ) AS you_responded
       FROM ubid_wanted_post p
      WHERE p.status = 'OPEN'
        AND (:dept::text IS NULL OR p.department_id = :dept)
        AND (:cat::text  IS NULL OR p.category_id   = :cat)
        AND (:cur::text  IS NULL OR p.budget_currency_code = :cur)
      ORDER BY p.created_at DESC
      LIMIT :limit`,
    {
      s: seller_id.trim(), dept: filters.department_id ?? null,
      cat: filters.category_id ?? null, cur: filters.currency_code ?? null, limit,
    }
  )
  return rows.map(publicPostView)
}

/** One open post, in the same seller-safe shape as the browse. */
export const openPostForSeller = async (
  sql: SqlRunner,
  seller_id: string,
  post_id: string
): Promise<WantedPostPublicView | null> => {
  if (!seller_id?.trim() || !post_id) {
    return null
  }
  const { rows } = await sql.raw<WantedPostRow & { you_responded: boolean }>(
    `SELECT ${PUBLIC_POST_COLUMNS},
            EXISTS (
              SELECT 1 FROM ubid_wanted_response mine
               WHERE mine.post_id = p.id AND mine.seller_id = :s
                 AND mine.status = 'ACTIVE'
            ) AS you_responded
       FROM ubid_wanted_post p
      WHERE p.id = :p AND p.status = 'OPEN'`,
    { s: seller_id.trim(), p: post_id }
  )
  return rows[0] ? publicPostView(rows[0]) : null
}

/**
 * Respond to a post.
 *
 * The post's openness is checked by the INSERT itself — `SELECT … FROM
 * ubid_wanted_post WHERE id = :p AND status = 'OPEN'` inserts zero rows when the
 * post is missing or closed. No read-then-write window, and no handler that can
 * decide to skip the check.
 */
export const createResponse = async (
  sql: SqlRunner,
  seller_id: string,
  post_id: string,
  input: CreateWantedResponseInput
): Promise<WantedResponseRow | null> => {
  if (!seller_id?.trim()) {
    throw new WantedRejected("seller_id is required to respond", ["seller_id"])
  }
  const body = validateResponse(input)

  try {
    const { rows } = await sql.raw<WantedResponseRow>(
      `INSERT INTO ubid_wanted_response
         (id, post_id, seller_id, message, offer_id, variant_id,
          offered_amount_minor, offered_currency_code, available_quantity)
       SELECT :id::text, p.id, :s::text, :msg::text, :offer::text, :variant::text,
              :amount::bigint, :currency::text, :qty::integer
         FROM ubid_wanted_post p
        WHERE p.id = :p AND p.status = 'OPEN'
       RETURNING *`,
      {
        id: newResponseId(), s: seller_id.trim(), p: post_id, msg: body.message,
        offer: body.offer_id, variant: body.variant_id,
        amount: body.offered_amount_minor, currency: body.offered_currency_code,
        qty: body.available_quantity,
      }
    )
    return rows[0] ?? null
  } catch (e) {
    if (isUniqueViolation(e)) {
      throw new WantedConflict(
        "you already have a live response to this post — edit or withdraw it instead"
      )
    }
    throw e
  }
}

/**
 * 🔒 The seller's own response, and only their own.
 *
 * `seller_id = :s` is in the predicate. Another seller's response to the same
 * post is not found — which is the competitor-visibility ruling enforced where
 * it cannot be bypassed, rather than as a field the renderer agrees to hide.
 */
export const responseForSeller = async (
  sql: SqlRunner,
  seller_id: string,
  id: string
): Promise<WantedResponseRow | null> => {
  if (!seller_id?.trim() || !id) {
    return null
  }
  const { rows } = await sql.raw<WantedResponseRow>(
    `SELECT * FROM ubid_wanted_response WHERE id = :id AND seller_id = :s`,
    { id, s: seller_id.trim() }
  )
  return rows[0] ?? null
}

/** This seller's live response to one post, if they have one. */
export const myResponseToPost = async (
  sql: SqlRunner,
  seller_id: string,
  post_id: string
): Promise<WantedResponseRow | null> => {
  if (!seller_id?.trim() || !post_id) {
    return null
  }
  const { rows } = await sql.raw<WantedResponseRow>(
    `SELECT * FROM ubid_wanted_response
      WHERE post_id = :p AND seller_id = :s AND status = 'ACTIVE'`,
    { p: post_id, s: seller_id.trim() }
  )
  return rows[0] ?? null
}

/** Every response this seller has made. Never another seller's. */
export const listResponsesForSeller = async (
  sql: SqlRunner,
  seller_id: string,
  limit = 50
): Promise<WantedResponseRow[]> => {
  if (!seller_id?.trim()) {
    return []
  }
  const { rows } = await sql.raw<WantedResponseRow>(
    `SELECT * FROM ubid_wanted_response
      WHERE seller_id = :s ORDER BY created_at DESC LIMIT :limit`,
    { s: seller_id.trim(), limit: Math.min(Math.max(limit, 1), 200) }
  )
  return rows
}

/**
 * Scoped edit of a seller's own response.
 *
 * `status = 'ACTIVE'` is in the predicate as well as `seller_id`: once a buyer
 * has accepted or declined, the text they answered must not change underneath
 * them.
 */
export const updateResponseForSeller = async (
  sql: SqlRunner,
  seller_id: string,
  id: string,
  patch: UpdateWantedResponseInput
): Promise<WantedResponseRow | null> => {
  const current = await responseForSeller(sql, seller_id, id)
  if (!current || current.status !== "ACTIVE") {
    return null
  }

  const merged = validateResponse({
    message: patch.message !== undefined ? patch.message : current.message,
    offer_id: patch.offer_id !== undefined ? patch.offer_id : current.offer_id,
    variant_id: patch.variant_id !== undefined ? patch.variant_id : current.variant_id,
    offered_amount_minor:
      patch.offered_amount_minor !== undefined
        ? patch.offered_amount_minor
        : asMinor(current.offered_amount_minor),
    offered_currency_code:
      patch.offered_currency_code !== undefined
        ? patch.offered_currency_code
        : current.offered_currency_code,
    available_quantity:
      patch.available_quantity !== undefined
        ? patch.available_quantity
        : current.available_quantity,
  })

  const { rows } = await sql.raw<WantedResponseRow>(
    `UPDATE ubid_wanted_response
        SET message = :msg, offer_id = :offer, variant_id = :variant,
            offered_amount_minor = :amount, offered_currency_code = :currency,
            available_quantity = :qty, updated_at = now()
      WHERE id = :id AND seller_id = :s AND status = 'ACTIVE'
      RETURNING *`,
    {
      id, s: seller_id.trim(), msg: merged.message, offer: merged.offer_id,
      variant: merged.variant_id, amount: merged.offered_amount_minor,
      currency: merged.offered_currency_code, qty: merged.available_quantity,
    }
  )
  return rows[0] ?? null
}

/** The seller's own retraction. Scoped the same way, for the same reason. */
export const withdrawResponseForSeller = async (
  sql: SqlRunner,
  seller_id: string,
  id: string
): Promise<WantedResponseRow | null> => {
  if (!seller_id?.trim() || !id) {
    return null
  }
  const { rows } = await sql.raw<WantedResponseRow>(
    `UPDATE ubid_wanted_response
        SET status = 'WITHDRAWN', withdrawn_at = now(), updated_at = now()
      WHERE id = :id AND seller_id = :s AND status = 'ACTIVE'
      RETURNING *`,
    { id, s: seller_id.trim() }
  )
  return rows[0] ?? null
}

/* ── views ─────────────────────────────────────────────────────────────── */

/** Minor units come back as integers, not pg's bigint strings. */
export const postView = (row: WantedPostRow) => ({
  ...row,
  budget_amount_minor: asMinor(row.budget_amount_minor),
})

export const responseView = (row: WantedResponseRow) => ({
  ...row,
  offered_amount_minor: asMinor(row.offered_amount_minor),
})

function publicPostView(
  row: WantedPostRow & { you_responded: boolean }
): WantedPostPublicView {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    category_id: row.category_id,
    department_id: row.department_id,
    budget_amount_minor: asMinor(row.budget_amount_minor),
    budget_currency_code: row.budget_currency_code,
    quantity: row.quantity,
    status: row.status,
    created_at: row.created_at,
    you_responded: row.you_responded === true,
  }
}
