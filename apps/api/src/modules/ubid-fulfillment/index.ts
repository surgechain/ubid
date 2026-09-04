/**
 * uBid carrier fulfillment provider module (F-34).
 *
 * Registered through Medusa's own provider mechanism so the fulfillment module
 * stays the authority. Adding a carrier is a configuration change here plus a
 * carrier adapter — never a change to marketplace code.
 */

import { ModuleProvider, Modules } from "@medusajs/framework/utils"

import { UbidCarrierFulfillmentService } from "./services/ubid-carrier-fulfillment"

export default ModuleProvider(Modules.FULFILLMENT, {
  services: [UbidCarrierFulfillmentService],
})
