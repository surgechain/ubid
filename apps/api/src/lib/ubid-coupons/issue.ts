import crypto from "crypto"

import { CouponRejected } from "./errors"
import {
  DEFAULT_EXPIRY_DAYS,
  codeFor,
  promotionInputFor,
  timestampFrom,
  validateSpec,
} from "./promotions"
import type { PromotionWriter } from "./promotions"
import type { CouponSpec, IssuedCoupon, SqlRunner } from "./types"

/**
 * Issue a coupon: a real Medusa promotion, plus the row that says whose it is.
 *
 * 🔑 THE SAME IDEMPOTENCY KEY NEVER GRANTS TWICE, and it is guarded in two
 * independent places rather than one:
 *
 *   * `ubid_coupon_grant.idempotency_key` is UNIQUE, so the reservation below
 *     either wins or finds the winner. Never an application check — a check is
 *     what two concurrent spins both pass.
 *   * the promotion CODE is derived from the same key, so even a path that
 *     skipped this table entirely would collide on Medusa's own unique code
 *     index. The second guard exists because the first one protects a table,
 *     and what actually costs money is the promotion.
 *
 * The order matters. The key is reserved BEFORE the promotion is created, so a
 * replay arriving mid-flight finds the reservation instead of racing past an
 * empty table and creating a second promotion. If the promotion then fails to
 * be created, the unlinked reservation is removed — the database permits
 * deleting a grant only while no promotion is linked to it — so a transient
 * failure costs the customer a retry rather than the coupon they won.
 *
 * ⛔ Nothing here reads an order, a cart or a payment. A reward is never
 * conditioned on having bought something; `min_spend_minor` is a term of the
 * discount, applied by Medusa when the coupon is SPENT.
 */
export const issueCoupon = async (
  knex: SqlRunner,
  promotions: PromotionWriter,
  spec: CouponSpec,
  opts: { now?: Date; expiry_days?: number } = {}
): Promise<IssuedCoupon> => {
  validateSpec(spec)
  const now = opts.now ?? new Date()
  const code = codeFor(spec.idempotency_key)

  // 1. Reserve the key. ON CONFLICT DO NOTHING, so a replay gets no row back.
  const grant_id = `ubcpn_${crypto.randomBytes(12).toString("hex")}`
  const reserved = await knex.raw(
    `INSERT INTO ubid_coupon_grant
       (id, customer_id, source_type, source_id, discount_type, percent_bps,
        fixed_minor, currency_code, min_spend_minor, idempotency_key)
     VALUES (:id, :c, :st, :sid, :dt, :bps, :fixed, :cur, :min, :key)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    {
      id: grant_id,
      c: spec.customer_id,
      st: spec.source_type,
      sid: spec.source_id ?? null,
      dt: spec.discount_type,
      bps: spec.discount_type === "PERCENT" ? spec.percent_bps : null,
      fixed: spec.discount_type === "FIXED" ? spec.fixed_minor : null,
      cur: spec.currency_code ?? null,
      min: spec.min_spend_minor,
      key: spec.idempotency_key,
    }
  )

  // Whether WE reserved the key or merely found somebody else's reservation.
  // It decides whether the cleanup path below may remove the row: deleting a
  // reservation a concurrent caller is still using would hand that caller's
  // customer nothing while this one reported success.
  const mine = reserved.rows.length > 0
  const existing = mine ? null : await grantForKey(knex, spec.idempotency_key)

  if (existing && existing.promotion_id) {
    // Already issued. Report the ORIGINAL coupon; issue nothing.
    const expires_at = await expiryFor(knex, existing.promotion_id)
    return {
      grant_id: existing.id,
      promotion_id: existing.promotion_id,
      code: existing.promotion_code ?? code,
      campaign_id: existing.campaign_id ?? "",
      expires_at,
      duplicate: true,
    }
  }

  // Either we just reserved the key, or a previous attempt reserved it and died
  // before linking a promotion. Both finish the same way, which is what makes a
  // retry after a crash recover instead of stranding the reward.
  const id = existing ? existing.id : grant_id

  let created: { promotion_id: string; campaign_id: string; ends_at: Date }
  try {
    created = await promotions.createCoupon(
      promotionInputFor(spec, {
        now,
        expiry_days: opts.expiry_days ?? DEFAULT_EXPIRY_DAYS,
        code,
      })
    )
  } catch (e) {
    // Nothing was granted, so release the key rather than burning it — but only
    // if this call is the one holding it. The delete trigger allows this at all
    // only while promotion_id is still NULL.
    if (mine) {
      await knex
        .raw(`DELETE FROM ubid_coupon_grant WHERE id = :id AND promotion_id IS NULL`, { id })
        .catch(() => undefined)
    }
    throw e instanceof Error ? e : new CouponRejected(String(e))
  }

  await knex.raw(
    `UPDATE ubid_coupon_grant
        SET promotion_id = :pid, promotion_code = :code, campaign_id = :cid
      WHERE id = :id AND promotion_id IS NULL`,
    { pid: created.promotion_id, code, cid: created.campaign_id, id }
  )

  return {
    grant_id: id,
    promotion_id: created.promotion_id,
    code,
    campaign_id: created.campaign_id,
    // 🔑 Read back from the campaign, not computed from `expiry_days`. The
    // wallet's countdown has to come from the row a cart will be judged
    // against, or the two can disagree and the buyer believes the wrong one.
    expires_at: created.ends_at,
    duplicate: false,
  }
}

interface GrantRow {
  id: string
  promotion_id: string | null
  promotion_code: string | null
  campaign_id: string | null
}

const grantForKey = async (knex: SqlRunner, key: string): Promise<GrantRow | null> => {
  const { rows } = await knex.raw(
    `SELECT id, promotion_id, promotion_code, campaign_id
       FROM ubid_coupon_grant WHERE idempotency_key = :k`,
    { k: key }
  )
  const row = rows[0]
  if (!row) return null
  return {
    id: String(row.id),
    promotion_id: row.promotion_id === null ? null : String(row.promotion_id),
    promotion_code: row.promotion_code === null ? null : String(row.promotion_code),
    campaign_id: row.campaign_id === null ? null : String(row.campaign_id),
  }
}

const expiryFor = async (knex: SqlRunner, promotion_id: string): Promise<Date> => {
  const { rows } = await knex.raw(
    `SELECT c.ends_at
       FROM promotion p
       JOIN promotion_campaign c ON c.id = p.campaign_id AND c.deleted_at IS NULL
      WHERE p.id = :id AND p.deleted_at IS NULL`,
    { id: promotion_id }
  )
  const ends_at = rows[0]?.ends_at
  if (!ends_at) {
    throw new CouponRejected(`promotion ${promotion_id} has no campaign window, so it has no expiry`)
  }
  return timestampFrom(ends_at)
}
