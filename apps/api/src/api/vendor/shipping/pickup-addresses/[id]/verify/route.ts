import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { sellerIdFrom } from "../../../../../../lib/ubid-import/seller"
import { CarrierNotConnected } from "../../../../../../lib/ubid-shipping/carrier/base"
import { OriginRejected } from "../../../../../../lib/ubid-shipping/repo"
import type { Destination, SqlRunner } from "../../../../../../lib/ubid-shipping/types"
import {
  verifyPickupAddress, VerificationRefused,
} from "../../../../../../lib/ubid-shipping/verification"

/**
 * F-31 · Ask a carrier to confirm it covers this pickup address.
 *
 * This is the only route that can move an address to SERVICEABLE, and it does
 * so only by relaying a connected carrier's answer — see verification.ts for
 * what "verified" is defined to mean and why nothing weaker qualifies.
 *
 * 409 rather than 500 on a refusal: an unconnected carrier is the expected
 * state of this deployment, not a server fault, and the seller needs to be told
 * their address is still unverified rather than shown an error page.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  }

  const body = (req.body ?? {}) as {
    carrier?: string
    destination?: Destination
  }
  if (!body.carrier) {
    return res.status(400).json({ message: "carrier is required", missing: ["carrier"] })
  }
  if (!body.destination) {
    // No default destination. Serviceability is answered for a route, and a
    // destination chosen here would record a confirmation about a shipment
    // nobody is sending.
    return res.status(400).json({ message: "destination is required", missing: ["destination"] })
  }

  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION) as SqlRunner
  try {
    const outcome = await verifyPickupAddress(knex, {
      seller_id: sellerId,
      address_id: req.params.id,
      carrier_id: body.carrier,
      destination: body.destination,
    })
    if (!outcome) return res.status(404).json({ message: "pickup address not found" })
    res.json({ verification: outcome })
  } catch (e) {
    if (e instanceof OriginRejected) {
      return res.status(400).json({ message: e.message, missing: e.missing })
    }
    if (e instanceof CarrierNotConnected || e instanceof VerificationRefused) {
      return res.status(409).json({ message: e.message, verified: false })
    }
    throw e
  }
}
