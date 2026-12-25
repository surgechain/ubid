import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { sellerIdFrom } from "../../../../lib/ubid-import/seller"
import {
  endFlashDeal,
  FlashDealRejected,
  updateFlashDeal,
  type FlashDealPatch,
} from "../../../../lib/ubid-merchandising/flash-deals"

type SqlRunner = {
  raw: (
    sql: string,
    binds?: Record<string, unknown>
  ) => Promise<{ rows: Array<Record<string, unknown>> }>
}

const refused = (res: MedusaResponse, e: unknown) => {
  if (e instanceof FlashDealRejected) {
    return res.status(e.status).json({ message: e.message })
  }
  throw e
}

const dealId = (req: MedusaRequest): string =>
  typeof req.params.id === "string" ? req.params.id.trim() : ""

/**
 * POST /vendor/flash-deals/:id — change a live deal's price or window.
 *
 * Every refusal the create path applies is re-applied against the merged
 * state, because an edit can break an invariant a create satisfied: a seller
 * who raises their deal above the base price has stopped running a deal.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res
      .status(400)
      .json({ message: "x-seller-id header is required for vendor routes" })
  }
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  try {
    const deal = await updateFlashDeal(
      knex, sellerId, dealId(req), (req.body ?? {}) as FlashDealPatch
    )
    res.json({ flash_deal: deal })
  } catch (e) {
    refused(res, e)
  }
}

/**
 * DELETE /vendor/flash-deals/:id — end a deal early.
 *
 * The list is demoted and its window shut in the same statement, so both of
 * the reader's guards close together. The price row stays: it is the record of
 * what this seller actually charged, and C-12 keeps that append-only.
 */
export const DELETE = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res
      .status(400)
      .json({ message: "x-seller-id header is required for vendor routes" })
  }
  const knex = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)
  try {
    const ended = await endFlashDeal(knex, sellerId, dealId(req))
    res.json({ flash_deal: ended })
  } catch (e) {
    refused(res, e)
  }
}
