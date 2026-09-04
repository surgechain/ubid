import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { sellerIdFrom } from "../../../../lib/ubid-import/seller"
import {
  createPickupAddress, listPickupAddresses, OriginRejected,
} from "../../../../lib/ubid-shipping/repo"

/**
 * F-31 · The seller's shipping origins.
 *
 * This is the entry path for legitimate PH pickup data. It is deliberately the
 * only way an origin is created: the repo validates the four-level address and
 * the database refuses a blank barangay, so there is no route by which an
 * unusable origin reaches a waybill.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  }
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  res.json({ pickup_addresses: await listPickupAddresses(knex, sellerId) })
}

export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  }
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  try {
    const address = await createPickupAddress(knex, sellerId, (req.body ?? {}) as any)
    res.status(201).json({ pickup_address: address })
  } catch (e) {
    if (e instanceof OriginRejected) {
      // Naming the missing fields matters: a seller told only "invalid" will
      // guess, and a guessed address is a parcel that goes to the wrong place.
      return res.status(400).json({ message: e.message, missing: e.missing })
    }
    throw e
  }
}
