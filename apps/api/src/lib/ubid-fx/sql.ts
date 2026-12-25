/**
 * F-38 · The reads. Every statement in this file is read-only.
 *
 * The gate never writes. The 1,112 cloned rows are evidence and the owner's
 * ruling is to delete nothing and re-price nothing; on top of that, `price`
 * carries three append-only ubid_price_recorder_* triggers, so a single
 * UPDATE here would permanently manufacture history rows. There is therefore
 * no INSERT, UPDATE or DELETE against `price` anywhere in ubid-fx.
 *
 * "Buyer-visible" is NOT defined here. It is defined once, in the
 * ubid_php_price_provenance view, and read from it.
 */

import type { CurrencyPair, PhpPriceRow } from "./types"

export type SqlRunner = {
  query: (
    text: string,
    values?: unknown[]
  ) => Promise<{ rows: Record<string, unknown>[] }>
}

export const REQUIRED_OBJECTS = [
  "ubid_fx_rate",
  "ubid_price_provenance",
  "ubid_php_price_provenance",
] as const

/**
 * Which of the gate's own objects the database has.
 *
 * A missing object makes the gate UNCHECKABLE, never passing: the failure this
 * exists to prevent is code trusting a schema nobody looked at, and a guard
 * that reads an empty answer as "clean" is the same bug one level up.
 */
export async function probeObjects(db: SqlRunner): Promise<{
  present: string[]
  absent: string[]
}> {
  const { rows } = await db.query(
    `SELECT c.relname AS name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = ANY($1::text[])
        AND c.relkind IN ('r', 'v', 'm', 'p')`,
    [[...REQUIRED_OBJECTS]]
  )
  const present = rows.map((r) => String(r.name))
  return {
    present,
    absent: REQUIRED_OBJECTS.filter((o) => !present.includes(o)),
  }
}

const num = (v: unknown): number =>
  typeof v === "number" ? v : Number(v as string)

const str = (v: unknown): string | null =>
  v === null || v === undefined ? null : String(v)

/** Every live peso price, with the basis the database can answer for it. */
export async function readPhpPrices(db: SqlRunner): Promise<PhpPriceRow[]> {
  const { rows } = await db.query(
    `SELECT price_id, price_set_id, amount::float8 AS amount, price_list_id,
            offer_id, seller_id, variant_id, product_id, basis, buyer_visible
       FROM ubid_php_price_provenance
      ORDER BY price_id`
  )
  return rows.map((r) => ({
    price_id: String(r.price_id),
    price_set_id: String(r.price_set_id),
    amount: num(r.amount),
    price_list_id: str(r.price_list_id),
    offer_id: str(r.offer_id),
    seller_id: str(r.seller_id),
    variant_id: str(r.variant_id),
    product_id: str(r.product_id),
    basis: String(r.basis) as PhpPriceRow["basis"],
    buyer_visible: r.buyer_visible === true,
  }))
}

/**
 * Each peso price beside every live non-peso price it could have been
 * converted FROM.
 *
 * The pairing key is the price set, because Mercur keeps an offer's whole
 * ladder on the master variant's price set; where both sides carry an
 * `offer_id` rule the values must agree, which is what distinguishes one
 * seller's price from another's on a shared variant. Probed against the live
 * database 2026-12-25: this pairing recovers all 1,112 cloned rows (1,112
 * share a price_set with their USD source; 1,102 of those also share an
 * offer_id rule, so pairing on the rule ALONE would have missed 10).
 */
export async function readCurrencyPairs(db: SqlRunner): Promise<CurrencyPair[]> {
  const { rows } = await db.query(
    `WITH php AS (
       SELECT price_id, price_set_id, amount, offer_id, seller_id, product_id,
              basis, buyer_visible, rate, base_currency
         FROM ubid_php_price_provenance
     ), src AS (
       SELECT s.id, s.price_set_id, s.currency_code, s.amount,
              sr.value AS offer_id
         FROM price s
         LEFT JOIN price_rule sr
                ON sr.price_id = s.id
               AND sr.attribute = 'offer_id'
               AND sr.deleted_at IS NULL
        WHERE s.currency_code <> 'php'
          AND s.deleted_at IS NULL
          AND s.amount > 0
     )
     SELECT php.price_id,
            php.amount::float8        AS php_amount,
            src.id                    AS source_price_id,
            src.currency_code         AS source_currency,
            src.amount::float8        AS source_amount,
            php.seller_id,
            cat.product_category_id   AS category_id,
            php.buyer_visible,
            php.basis,
            php.rate::float8          AS recorded_rate,
            php.base_currency         AS recorded_base_currency
       FROM php
       JOIN src
         ON src.price_set_id = php.price_set_id
        AND (php.offer_id IS NULL OR src.offer_id IS NULL
             OR src.offer_id = php.offer_id)
       LEFT JOIN LATERAL (
            SELECT pcp.product_category_id
              FROM product_category_product pcp
             WHERE pcp.product_id = php.product_id
             ORDER BY pcp.product_category_id
             LIMIT 1
       ) cat ON true
      ORDER BY php.price_id, src.id`
  )
  return rows.map((r) => ({
    price_id: String(r.price_id),
    php_amount: num(r.php_amount),
    source_price_id: String(r.source_price_id),
    source_currency: String(r.source_currency),
    source_amount: num(r.source_amount),
    seller_id: str(r.seller_id),
    category_id: str(r.category_id),
    buyer_visible: r.buyer_visible === true,
    basis: String(r.basis) as CurrencyPair["basis"],
    recorded_rate:
      r.recorded_rate === null || r.recorded_rate === undefined
        ? null
        : num(r.recorded_rate),
    recorded_base_currency: str(r.recorded_base_currency),
  }))
}

/**
 * Provenance rows naming a price that is gone. Reported, never deleted: a
 * record of where a deleted price came from is evidence, not litter.
 */
export async function readOrphanedProvenance(
  db: SqlRunner
): Promise<string[]> {
  const { rows } = await db.query(
    `SELECT pp.price_id
       FROM ubid_price_provenance pp
       LEFT JOIN price p ON p.id = pp.price_id
      WHERE p.id IS NULL
      ORDER BY pp.price_id`
  )
  return rows.map((r) => String(r.price_id))
}
