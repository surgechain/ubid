/**
 * ⛔ F-32 · SEPARATE, REVERSIBLE STEP — SUSPEND THE EUROPEAN SEED SELLERS.
 *
 * This is deliberately NOT part of `seed-ph-supply.ts`. Adding PH supply is
 * additive and safe to run; taking the European demo sellers off the storefront
 * is a decision about what buyers see, and it must be taken on its own, by
 * someone who meant to take it.
 *
 *   medusa exec ./src/scripts/suspend-eu-seed-sellers.ts                     # plan only
 *   medusa exec ./src/scripts/suspend-eu-seed-sellers.ts -- --apply
 *   medusa exec ./src/scripts/suspend-eu-seed-sellers.ts -- --apply --all-eur
 *   medusa exec ./src/scripts/suspend-eu-seed-sellers.ts -- --apply --restore
 *
 * What it changes: `seller.status` and `seller.status_reason`. Nothing else.
 *
 * What it does NOT change: no product, no variant, no offer, no price, no
 * currency. Nothing is converted and nothing is deleted. `ubid_price_history`
 * is a trigger on `price`; this script never writes to `price`, so it adds no
 * history row at all — which is the whole reason suspension was ruled instead
 * of re-pricing.
 *
 * Reversibility is stored, not assumed: each seller's status is written to
 * `ubid_seed_seller_suspension` BEFORE it is changed, and `--restore` reads the
 * recorded value back. A restore that had to guess the prior status would not
 * be a restore.
 */

import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { MercurModules, SellerStatus } from "@mercurjs/types"

import type { SqlRunner } from "./ph-supply/invariants"

const RULING_REF = "F-32 · add PH supply beside the EU demo data; suspend, never convert"
const REASON =
  "European demo seed seller withheld from a Philippine storefront (F-32). Catalogue, offers and prices are untouched."
const ACTOR = "seed-ph-supply/suspend-eu-seed-sellers"

const SEED_SELLER_EMAILS = [
  "seller@mercur.dev",
  "kickz@mercur.dev",
  "trailhead@mercur.dev",
  "urbanstep@mercur.dev",
  "peakpace@mercur.dev",
]

/**
 * The only seller mutation this script is allowed to make. Narrowing the
 * resolved module to this shape is what stops a later edit reaching for
 * `deleteSellers` or a price field from the same handle.
 */
interface SellerStatusWriter {
  updateSellers: (data: {
    id: string
    status: string
    status_reason: string | null
  }) => Promise<unknown>
}

interface SellerRow {
  id: string
  name: string
  email: string
  status: string
  currency_code: string
}

export default async function suspendEuSeedSellers({ container, args }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const knex = container.resolve(
    ContainerRegistrationKeys.PG_CONNECTION
  ) as SqlRunner
  const sellerModule = container.resolve(
    MercurModules.SELLER
  ) as SellerStatusWriter

  const apply = args.includes("--apply")
  const restore = args.includes("--restore")
  const allEur = args.includes("--all-eur")

  const { rows: tableCheck } = await knex.raw(
    `SELECT to_regclass('public.ubid_seed_seller_suspension') AS t`
  )
  if (!tableCheck[0]?.t) {
    throw new Error(
      "ubid_seed_seller_suspension is missing — apply ops/migrations/2026-12-25-ubid-ph-fixture-marker.sql first"
    )
  }

  if (restore) {
    const { rows: open } = await knex.raw(
      `SELECT s.seller_id, s.previous_status, se.name, se.status AS current_status
         FROM ubid_seed_seller_suspension s
         JOIN seller se ON se.id = s.seller_id
        WHERE s.restored_at IS NULL
        ORDER BY se.name`
    )

    logger.info(`${open.length} suspensions are open and restorable.`)
    for (const row of open) {
      logger.info(
        `  ${String(row.name)} — ${String(row.current_status)} would return to ${String(row.previous_status)}`
      )
    }

    if (!apply) {
      logger.info("Dry run. Re-run with `-- --apply --restore` to restore.")
      return
    }

    for (const row of open) {
      await sellerModule.updateSellers({
        id: String(row.seller_id),
        status: String(row.previous_status),
        status_reason: null,
      })
      await knex.raw(
        `UPDATE ubid_seed_seller_suspension
            SET restored_at = now(), restored_by = :actor
          WHERE seller_id = :id AND restored_at IS NULL`,
        { id: String(row.seller_id), actor: ACTOR }
      )
    }
    logger.info(`Restored ${open.length} sellers to their recorded prior status.`)
    return
  }

  const { rows: candidates } = allEur
    ? await knex.raw(
        `SELECT id, name, email, status, currency_code
           FROM seller
          WHERE currency_code = 'eur'
            AND status <> :suspended
            AND deleted_at IS NULL
          ORDER BY name`,
        { suspended: SellerStatus.SUSPENDED }
      )
    : await knex.raw(
        `SELECT id, name, email, status, currency_code
           FROM seller
          WHERE email = ANY(:emails)
            AND status <> :suspended
            AND deleted_at IS NULL
          ORDER BY name`,
        { emails: SEED_SELLER_EMAILS, suspended: SellerStatus.SUSPENDED }
      )

  const targets: SellerRow[] = candidates.map((row) => ({
    id: String(row.id),
    name: String(row.name),
    email: String(row.email),
    status: String(row.status),
    currency_code: String(row.currency_code),
  }))

  const nonEur = targets.filter((row) => row.currency_code !== "eur")
  if (nonEur.length > 0) {
    throw new Error(
      `refusing: ${nonEur.map((r) => r.name).join(", ")} are not eur sellers; this script suspends European seed sellers only`
    )
  }

  logger.info(
    `${targets.length} seed sellers would be suspended (${allEur ? "every eur seller" : "the five seed emails"}):`
  )
  for (const row of targets) {
    logger.info(`  ${row.name} <${row.email}> — ${row.status} -> ${SellerStatus.SUSPENDED}`)
  }
  logger.info(
    "No product, offer or price is read or written by this script; nothing is converted or deleted."
  )

  if (!apply) {
    logger.info("Dry run. Re-run with `-- --apply` to suspend.")
    return
  }

  for (const row of targets) {
    await knex.raw(
      `INSERT INTO ubid_seed_seller_suspension
         (seller_id, previous_status, applied_status, reason, ruling_ref, suspended_by)
       VALUES (:id, :prev, :applied, :reason, :ruling, :actor)
       ON CONFLICT (seller_id) DO UPDATE
         SET previous_status = EXCLUDED.previous_status,
             applied_status  = EXCLUDED.applied_status,
             reason          = EXCLUDED.reason,
             ruling_ref      = EXCLUDED.ruling_ref,
             suspended_at    = now(),
             suspended_by    = EXCLUDED.suspended_by,
             restored_at     = NULL,
             restored_by     = NULL`,
      {
        id: row.id,
        prev: row.status,
        applied: SellerStatus.SUSPENDED,
        reason: REASON,
        ruling: RULING_REF,
        actor: ACTOR,
      }
    )

    await sellerModule.updateSellers({
      id: row.id,
      status: SellerStatus.SUSPENDED,
      status_reason: REASON,
    })
  }

  logger.info(
    `Suspended ${targets.length} seed sellers. Reverse with \`-- --apply --restore\`.`
  )
}
