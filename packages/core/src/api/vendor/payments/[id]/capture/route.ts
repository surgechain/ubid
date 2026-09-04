import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { HttpTypes } from "@mercurjs/types"

import { assertSellerMayNotCapture } from "../../capture-authority"

/**
 * Retained deliberately rather than deleted.
 *
 * Removing the file would make this path 404, which reads as "no such endpoint"
 * and tells an integrator nothing. A refusal that explains itself is the more
 * honest answer, and it is what the F-25 negative controls assert against.
 */
export const POST = async (
  req: AuthenticatedMedusaRequest,
  _res: MedusaResponse<HttpTypes.VendorPaymentResponse>
) => {
  assertSellerMayNotCapture(req.seller_context!.seller_id, req.params.id)
}
