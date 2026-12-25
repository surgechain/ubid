/**
 * C-9 · the seller-facing write path for a flash deal.
 *
 * A flash deal is not a new price concept and this module does not invent one.
 * It writes exactly the shape `effectivePriceFor` (./index.ts:51) already
 * resolves, and nothing else:
 *
 *   price_list   type 'sale', status 'active', starts_at AND ends_at set,
 *                carrying ZERO price_list_rule rows
 *     └─ price   one row, in the offer's own price_set and currency
 *          └─ price_rule { attribute: 'offer_id', value: the seller's offer }
 *   pricing_price_list_seller_seller   the ownership link
 *
 * 🔑 The reader is the authority on what a deal means. Every refusal below
 * exists because the reader would otherwise accept the row and price nothing
 * with it — a seller told "published" about a deal that does not discount is
 * the dishonesty this lane exists to prevent. So the writer refuses; it never
 * repairs, never clamps, never silently drops a field.
 *
 * 🔑 Seller isolation is enforced in SQL, never as a handler condition. The
 * `offer` relation is joined with `seller_id = :s` in the WHERE clause, after
 * `variantsOfferedBySeller` (../ubid-shipping/repo.ts:230) — a caller that
 * forgets the check cannot widen it, because the row simply is not found.
 *
 * ⛔ Nothing here touches `ubid_price_history`. The C-12 trigger on `price`
 * records every write this module makes, append-only, on its own.
 */

import crypto from "crypto"

import { effectivePriceFor } from "./index"

type SqlRunner = {
  raw: (
    sql: string,
    binds?: Record<string, unknown>
  ) => Promise<{ rows: Array<Record<string, unknown>> }>
}

export class FlashDealRejected extends Error {
  readonly status: number
  constructor(reason: string, status = 400) {
    super(`flash deal refused — ${reason}`)
    this.name = "FlashDealRejected"
    this.status = status
  }
}

export interface FlashDealInput {
  offer_id?: unknown
  currency_code?: unknown
  amount_minor?: unknown
  starts_at?: unknown
  ends_at?: unknown
  title?: unknown
  description?: unknown
  status?: unknown
  rules?: unknown
}

export type FlashDealPatch = Omit<FlashDealInput, "offer_id">

export interface FlashDeal {
  price_list_id: string
  price_id: string
  offer_id: string
  seller_id: string
  currency_code: string
  amount_minor: number
  /** The offer's own base price in this currency — the number the deal beats. */
  base_amount_minor: number
  /** What a buyer would already have paid when the window opens. */
  reference_amount_minor: number
  starts_at: Date
  ends_at: Date
  status: string
  title: string
}

const newId = (prefix: string) => `${prefix}_ubfd_${crypto.randomBytes(12).toString("hex")}`

/**
 * Integer minor units in, an exact decimal string out.
 *
 * Medusa stores `amount` as numeric major units and the reader converts with
 * `round(amount * 100)`. Dividing in JavaScript would put a float between the
 * seller's centavos and the database, so the conversion is done on the digits.
 */
export const minorToMajorString = (minor: number): string => {
  const digits = Math.abs(minor).toString().padStart(3, "0")
  const sign = minor < 0 ? "-" : ""
  return `${sign}${digits.slice(0, -2)}.${digits.slice(-2)}`
}

const asTrimmedString = (value: unknown): string =>
  typeof value === "string" ? value.trim() : ""

const parseInstant = (value: unknown, field: string): Date => {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new FlashDealRejected(`${field} is not a date`)
    return value
  }
  const text = asTrimmedString(value)
  if (!text) {
    throw new FlashDealRejected(
      `${field} is required — a deal with no ${field} is not time-boxed, and the buyer surface has no countdown to render`
    )
  }
  const parsed = new Date(text)
  if (Number.isNaN(parsed.getTime())) throw new FlashDealRejected(`${field} is not a date`)
  return parsed
}

const parseAmountMinor = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new FlashDealRejected("amount_minor must be a number of integer minor units")
  }
  if (!Number.isInteger(value)) {
    throw new FlashDealRejected(
      "amount_minor must be whole minor units — a fractional centavo is a price nobody can be charged"
    )
  }
  if (value <= 0) {
    throw new FlashDealRejected("amount_minor must be greater than zero")
  }
  return value
}

interface DealWindow {
  starts_at: Date
  ends_at: Date
}

const parseWindow = (input: FlashDealInput, now: Date): DealWindow => {
  const starts_at = parseInstant(input.starts_at, "starts_at")
  const ends_at = parseInstant(input.ends_at, "ends_at")
  if (ends_at.getTime() <= starts_at.getTime()) {
    throw new FlashDealRejected("ends_at must be after starts_at")
  }
  if (ends_at.getTime() <= now.getTime()) {
    throw new FlashDealRejected(
      "the window has already closed — a deal that ends in the past can never price anything"
    )
  }
  return { starts_at, ends_at }
}

/**
 * A rule-carrying list belongs to ONE buyer — a negotiated entitlement, a
 * customer group — and `effectivePriceFor` refuses it for exactly that reason
 * (./index.ts:86). A flash deal is public by definition, so the field is
 * refused rather than quietly dropped: a seller who asked for a scoped deal
 * must be told they did not get one.
 */
const refuseBuyerScoping = (input: FlashDealInput): void => {
  if (input.rules === undefined || input.rules === null) return
  const rules = input.rules
  const empty =
    typeof rules === "object" && !Array.isArray(rules) && Object.keys(rules).length === 0
  if (empty) return
  throw new FlashDealRejected(
    "a flash deal carries no price_list_rule — a rule-carrying list is scoped to one buyer and must never reach a public surface"
  )
}

/**
 * Publishing is an explicit act. The generic price-list validator lets a list
 * be saved as a draft, and C-14's first mutation pass had a draft list pricing
 * an offer: refuse the word rather than store a deal that cannot discount.
 */
const refuseUnpublished = (input: FlashDealInput): void => {
  if (input.status === undefined || input.status === null) return
  if (asTrimmedString(input.status) !== "active") {
    throw new FlashDealRejected(
      "a flash deal is published or it does not exist — status must be 'active'"
    )
  }
}

/** Seller isolation, in the WHERE clause. A foreign offer is simply not found. */
const offerOwnedBySeller = async (
  knex: SqlRunner,
  seller_id: string,
  offer_id: string
): Promise<{ id: string; seller_id: string } | null> => {
  if (!seller_id || !offer_id) return null
  const { rows } = await knex.raw(
    `SELECT id, seller_id FROM offer
      WHERE id = :o AND seller_id = :s AND deleted_at IS NULL`,
    { o: offer_id, s: seller_id }
  )
  const row = rows[0]
  return row ? { id: String(row.id), seller_id: String(row.seller_id) } : null
}

const assertOwnedOffer = async (
  knex: SqlRunner,
  seller_id: string,
  offer_id: string
): Promise<void> => {
  if (await offerOwnedBySeller(knex, seller_id, offer_id)) return
  throw new FlashDealRejected("listing not found", 404)
}

/**
 * The offer's own base price in this currency, and the price_set it lives in.
 *
 * Two jobs in one read. The price_set is where the deal's price row has to go
 * — a flash price in a set of its own would be invisible to the resolver. And
 * its absence is the cross-currency refusal: a deal priced in a currency the
 * offer has no base price in is anchored to nothing, so no discount claim
 * about it could ever be true.
 */
const baseAnchor = async (
  knex: SqlRunner,
  offer_id: string,
  currency_code: string
): Promise<{ price_set_id: string; amount_minor: number } | null> => {
  const { rows } = await knex.raw(
    `SELECT p.price_set_id, round(p.amount * 100)::bigint AS amount_minor
       FROM price p
       JOIN price_rule pr ON pr.price_id = p.id AND pr.attribute = 'offer_id'
                         AND pr.value = :o AND pr.deleted_at IS NULL
      WHERE p.deleted_at IS NULL AND p.price_list_id IS NULL
        AND p.currency_code = :cur
      ORDER BY p.amount ASC
      LIMIT 1`,
    { o: offer_id, cur: currency_code }
  )
  const row = rows[0]
  return row
    ? { price_set_id: String(row.price_set_id), amount_minor: Number(row.amount_minor) }
    : null
}

/**
 * What a buyer would already pay when the window opens.
 *
 * Deliberately the reader's own answer rather than a second opinion, and
 * deliberately not a client-supplied "was": a deal is only a deal if it beats
 * the price the storefront would otherwise have shown at `starts_at`. When the
 * cheapest thing already running is the deal being edited, that list is
 * excluded — otherwise a seller could never lower their own live deal.
 */
const referenceAt = async (
  knex: SqlRunner,
  offer_id: string,
  currency_code: string,
  at: Date,
  base_amount_minor: number,
  exclude_price_list_id?: string
): Promise<number> => {
  const effective = await effectivePriceFor(knex, offer_id, currency_code, at)
  if (!effective) return base_amount_minor
  if (
    effective.source === "PROMOTION" &&
    exclude_price_list_id &&
    effective.price_list_id === exclude_price_list_id
  ) {
    return base_amount_minor
  }
  return Math.min(effective.amount_minor, base_amount_minor)
}

const assertDiscounts = (amount_minor: number, reference_amount_minor: number): void => {
  if (amount_minor > reference_amount_minor) {
    throw new FlashDealRejected(
      `a deal must be cheaper than the price a buyer would already pay (${reference_amount_minor} minor units) — the reader would return BASE and the deal would discount nothing`
    )
  }
  if (amount_minor === reference_amount_minor) {
    throw new FlashDealRejected(
      "a deal equal to the price a buyer would already pay is a countdown with no content"
    )
  }
}

export const createFlashDeal = async (
  knex: SqlRunner,
  seller_id: string,
  input: FlashDealInput
): Promise<FlashDeal> => {
  if (!asTrimmedString(seller_id)) {
    throw new FlashDealRejected("a seller must be resolved before a deal can be written", 401)
  }

  const offer_id = asTrimmedString(input.offer_id)
  if (!offer_id) throw new FlashDealRejected("offer_id is required")
  const currency_code = asTrimmedString(input.currency_code).toLowerCase()
  if (!currency_code) throw new FlashDealRejected("currency_code is required")

  refuseBuyerScoping(input)
  refuseUnpublished(input)

  const amount_minor = parseAmountMinor(input.amount_minor)
  const window = parseWindow(input, new Date())

  await assertOwnedOffer(knex, seller_id, offer_id)

  const anchor = await baseAnchor(knex, offer_id, currency_code)
  if (!anchor) {
    throw new FlashDealRejected(
      `this offer has no base price in ${currency_code} — a deal in a currency the offer is not priced in is anchored to nothing`
    )
  }

  const reference_amount_minor = await referenceAt(
    knex, offer_id, currency_code, window.starts_at, anchor.amount_minor
  )
  assertDiscounts(amount_minor, reference_amount_minor)

  const title = asTrimmedString(input.title) || `Flash deal · ${offer_id}`
  const description = asTrimmedString(input.description) || title

  /**
   * Written as a draft, published last.
   *
   * There is no transaction to lean on here — the reader resolves this list
   * through four tables — so the order is the safety net. A failure anywhere
   * before the final UPDATE leaves a draft list, and a draft prices nothing
   * (./index.ts:80). The deal becomes live only once its price, its offer rule
   * and its ownership link all exist.
   */
  const price_list_id = newId("plist")
  const price_id = newId("price")

  await knex.raw(
    `INSERT INTO price_list (id, title, description, type, status, starts_at, ends_at)
     VALUES (:id, :title, :descr, 'sale', 'draft', :starts, :ends)`,
    {
      id: price_list_id, title, descr: description,
      starts: window.starts_at.toISOString(), ends: window.ends_at.toISOString(),
    }
  )

  const amount = minorToMajorString(amount_minor)
  await knex.raw(
    `INSERT INTO price
       (id, title, price_set_id, currency_code, amount, raw_amount, rules_count, price_list_id)
     VALUES (:pid, :title, :pset, :cur, :amount,
             jsonb_build_object('value', CAST(:amount_text AS text), 'precision', 20), 1, :id)`,
    {
      pid: price_id, title, pset: anchor.price_set_id, cur: currency_code,
      amount, amount_text: amount, id: price_list_id,
    }
  )

  // rules_count above must match the number of live rules or the resolver
  // never matches the price at all.
  await knex.raw(
    `INSERT INTO price_rule (id, value, priority, price_id, attribute, operator)
     VALUES (:rid, :o, 0, :pid, 'offer_id', 'eq')`,
    { rid: newId("prule"), o: offer_id, pid: price_id }
  )

  await knex.raw(
    `INSERT INTO pricing_price_list_seller_seller (id, price_list_id, seller_id)
     VALUES (:lid, :id, :s)`,
    { lid: newId("pllink"), id: price_list_id, s: seller_id }
  )

  const { rows: published } = await knex.raw(
    `UPDATE price_list pl SET status = 'active', updated_at = now()
      WHERE pl.id = :id AND pl.deleted_at IS NULL AND pl.status = 'draft'
        AND pl.starts_at IS NOT NULL AND pl.ends_at IS NOT NULL
        AND pl.ends_at > now()
        AND NOT EXISTS (SELECT 1 FROM price_list_rule plr
                         WHERE plr.price_list_id = pl.id AND plr.deleted_at IS NULL)
      RETURNING pl.id, pl.status`,
    { id: price_list_id }
  )
  if (!published[0]) {
    throw new FlashDealRejected(
      "the deal could not be published and has been left as a draft, which prices nothing"
    )
  }

  return {
    price_list_id,
    price_id,
    offer_id,
    seller_id,
    currency_code,
    amount_minor,
    base_amount_minor: anchor.amount_minor,
    reference_amount_minor,
    starts_at: window.starts_at,
    ends_at: window.ends_at,
    status: "active",
    title,
  }
}

interface OwnedDealRow {
  price_list_id: string
  price_id: string
  offer_id: string
  currency_code: string
  amount_minor: number
  price_set_id: string
  status: string
  starts_at: Date
  ends_at: Date | null
  title: string
  description: string
}

/**
 * One seller's own deal, found on two independent SQL scopings: the ownership
 * link says this seller owns the list, and the `offer` relation says this
 * seller owns the offer the list prices. Either alone would be a weaker claim
 * than the invariant needs.
 */
const ownedDeal = async (
  knex: SqlRunner,
  seller_id: string,
  price_list_id: string
): Promise<OwnedDealRow | null> => {
  if (!seller_id || !price_list_id) return null
  const { rows } = await knex.raw(
    `SELECT pl.id AS price_list_id, pl.status, pl.starts_at, pl.ends_at,
            pl.title, pl.description,
            p.id AS price_id, p.price_set_id, p.currency_code,
            round(p.amount * 100)::bigint AS amount_minor,
            pr.value AS offer_id
       FROM price_list pl
       JOIN pricing_price_list_seller_seller pls
            ON pls.price_list_id = pl.id AND pls.seller_id = :s
           AND pls.deleted_at IS NULL
       JOIN price p ON p.price_list_id = pl.id AND p.deleted_at IS NULL
       JOIN price_rule pr ON pr.price_id = p.id AND pr.attribute = 'offer_id'
                         AND pr.deleted_at IS NULL
       JOIN offer o ON o.id = pr.value AND o.seller_id = :s AND o.deleted_at IS NULL
      WHERE pl.id = :id AND pl.deleted_at IS NULL
      ORDER BY p.created_at ASC
      LIMIT 1`,
    { s: seller_id, id: price_list_id }
  )
  const row = rows[0]
  if (!row) return null
  return {
    price_list_id: String(row.price_list_id),
    price_id: String(row.price_id),
    offer_id: String(row.offer_id),
    currency_code: String(row.currency_code),
    amount_minor: Number(row.amount_minor),
    price_set_id: String(row.price_set_id),
    status: String(row.status),
    starts_at: new Date(row.starts_at as string),
    ends_at: row.ends_at ? new Date(row.ends_at as string) : null,
    title: String(row.title),
    description: String(row.description ?? ""),
  }
}

export const updateFlashDeal = async (
  knex: SqlRunner,
  seller_id: string,
  price_list_id: string,
  patch: FlashDealPatch
): Promise<FlashDeal> => {
  if (!asTrimmedString(seller_id)) {
    throw new FlashDealRejected("a seller must be resolved before a deal can be written", 401)
  }

  refuseBuyerScoping(patch)
  refuseUnpublished(patch)

  const current = await ownedDeal(knex, seller_id, price_list_id)
  if (!current) throw new FlashDealRejected("flash deal not found", 404)

  const now = new Date()
  if (current.status !== "active") {
    throw new FlashDealRejected(
      "this deal is not published — an unpublished list prices nothing and is not edited back into life; publish a new deal instead"
    )
  }
  if (current.ends_at && current.ends_at.getTime() <= now.getTime()) {
    throw new FlashDealRejected(
      "this deal's window has already closed — run a new deal rather than reopening a closed one"
    )
  }

  const amount_minor =
    patch.amount_minor === undefined || patch.amount_minor === null
      ? current.amount_minor
      : parseAmountMinor(patch.amount_minor)

  const window = parseWindow(
    {
      starts_at: patch.starts_at ?? current.starts_at,
      ends_at: patch.ends_at ?? current.ends_at ?? undefined,
    },
    now
  )

  const anchor = await baseAnchor(knex, current.offer_id, current.currency_code)
  if (!anchor) {
    throw new FlashDealRejected(
      `this offer no longer has a base price in ${current.currency_code} — the deal is anchored to nothing`
    )
  }

  const reference_amount_minor = await referenceAt(
    knex, current.offer_id, current.currency_code, window.starts_at,
    anchor.amount_minor, current.price_list_id
  )
  assertDiscounts(amount_minor, reference_amount_minor)

  const title = asTrimmedString(patch.title) || current.title
  const description = asTrimmedString(patch.description) || current.description || title

  const { rows: updatedList } = await knex.raw(
    `UPDATE price_list pl
        SET title = :title, description = :descr, starts_at = :starts,
            ends_at = :ends, updated_at = now()
      WHERE pl.id = :id AND pl.deleted_at IS NULL AND pl.status = 'active'
        AND EXISTS (SELECT 1 FROM pricing_price_list_seller_seller pls
                     WHERE pls.price_list_id = pl.id AND pls.seller_id = :s
                       AND pls.deleted_at IS NULL)
      RETURNING pl.id`,
    {
      id: current.price_list_id, s: seller_id, title, descr: description,
      starts: window.starts_at.toISOString(), ends: window.ends_at.toISOString(),
    }
  )
  if (!updatedList[0]) throw new FlashDealRejected("flash deal not found", 404)

  if (amount_minor !== current.amount_minor) {
    const amount = minorToMajorString(amount_minor)
    await knex.raw(
      `UPDATE price
          SET amount = :amount,
              raw_amount = jsonb_build_object('value', CAST(:amount_text AS text), 'precision', 20),
              updated_at = now()
        WHERE id = :pid AND price_list_id = :id AND deleted_at IS NULL`,
      { amount, amount_text: amount, pid: current.price_id, id: current.price_list_id }
    )
  }

  return {
    price_list_id: current.price_list_id,
    price_id: current.price_id,
    offer_id: current.offer_id,
    seller_id,
    currency_code: current.currency_code,
    amount_minor,
    base_amount_minor: anchor.amount_minor,
    reference_amount_minor,
    starts_at: window.starts_at,
    ends_at: window.ends_at,
    status: "active",
    title,
  }
}

/**
 * End a deal early.
 *
 * Both of the reader's guards are closed at once — the window is shut and the
 * list is demoted — so a read that bypasses C-14 is wrong about less. The
 * price row is left in place: it is the seller's own history of what they
 * charged, and C-12 is append-only for the same reason.
 */
export const endFlashDeal = async (
  knex: SqlRunner,
  seller_id: string,
  price_list_id: string
): Promise<{ price_list_id: string; ends_at: Date; status: string }> => {
  if (!asTrimmedString(seller_id)) {
    throw new FlashDealRejected("a seller must be resolved before a deal can be written", 401)
  }
  const { rows } = await knex.raw(
    `UPDATE price_list pl
        SET ends_at = now(), status = 'draft', updated_at = now()
      WHERE pl.id = :id AND pl.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM pricing_price_list_seller_seller pls
                     WHERE pls.price_list_id = pl.id AND pls.seller_id = :s
                       AND pls.deleted_at IS NULL)
        AND EXISTS (SELECT 1
                      FROM price p
                      JOIN price_rule pr ON pr.price_id = p.id
                                        AND pr.attribute = 'offer_id'
                                        AND pr.deleted_at IS NULL
                      JOIN offer o ON o.id = pr.value AND o.seller_id = :s
                                  AND o.deleted_at IS NULL
                     WHERE p.price_list_id = pl.id AND p.deleted_at IS NULL)
      RETURNING pl.id, pl.ends_at, pl.status`,
    { id: price_list_id, s: seller_id }
  )
  const row = rows[0]
  if (!row) throw new FlashDealRejected("flash deal not found", 404)
  return {
    price_list_id: String(row.id),
    ends_at: new Date(row.ends_at as string),
    status: String(row.status),
  }
}

export interface FlashDealSummary {
  price_list_id: string
  offer_id: string
  currency_code: string
  amount_minor: number
  status: string
  starts_at: Date
  ends_at: Date | null
  title: string
  live: boolean
}

/** The seller's own deals, scoped on both relations the way `ownedDeal` is. */
export const listFlashDeals = async (
  knex: SqlRunner,
  seller_id: string,
  opts: { offer_id?: string; limit?: number } = {}
): Promise<FlashDealSummary[]> => {
  if (!asTrimmedString(seller_id)) return []
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200)
  const offer_id = asTrimmedString(opts.offer_id)
  const { rows } = await knex.raw(
    `SELECT pl.id AS price_list_id, pl.status, pl.starts_at, pl.ends_at, pl.title,
            p.currency_code, round(p.amount * 100)::bigint AS amount_minor,
            pr.value AS offer_id,
            (pl.status = 'active'
             AND (pl.starts_at IS NULL OR pl.starts_at <= now())
             AND (pl.ends_at   IS NULL OR pl.ends_at   >  now())) AS live
       FROM price_list pl
       JOIN pricing_price_list_seller_seller pls
            ON pls.price_list_id = pl.id AND pls.seller_id = :s
           AND pls.deleted_at IS NULL
       JOIN price p ON p.price_list_id = pl.id AND p.deleted_at IS NULL
       JOIN price_rule pr ON pr.price_id = p.id AND pr.attribute = 'offer_id'
                         AND pr.deleted_at IS NULL
       JOIN offer o ON o.id = pr.value AND o.seller_id = :s AND o.deleted_at IS NULL
      WHERE pl.deleted_at IS NULL AND pl.type = 'sale'
        ${offer_id ? "AND pr.value = :offer" : ""}
      ORDER BY pl.starts_at DESC NULLS LAST, pl.id ASC
      LIMIT :limit`,
    offer_id ? { s: seller_id, offer: offer_id, limit } : { s: seller_id, limit }
  )
  return rows.map((r) => ({
    price_list_id: String(r.price_list_id),
    offer_id: String(r.offer_id),
    currency_code: String(r.currency_code),
    amount_minor: Number(r.amount_minor),
    status: String(r.status),
    starts_at: new Date(r.starts_at as string),
    ends_at: r.ends_at ? new Date(r.ends_at as string) : null,
    title: String(r.title),
    live: Boolean(r.live),
  }))
}
