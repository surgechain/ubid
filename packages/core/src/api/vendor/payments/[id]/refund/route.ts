import { refundPaymentWorkflow } from "@medusajs/core-flows"
import {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { HttpTypes } from "@mercurjs/types"

import { refetchPayment } from "../../helpers"
import {
  assertRefundWithinAuthority,
  resolveSellerRefundAuthority,
} from "../../refund-authority"
import { VendorCreatePaymentRefundType } from "../../validators"

export const POST = async (
  req: AuthenticatedMedusaRequest<VendorCreatePaymentRefundType>,
  res: MedusaResponse<HttpTypes.VendorPaymentResponse>
) => {
  const sellerId = req.seller_context!.seller_id
  const { id } = req.params

  // Authority comes from the seller's own order, computed here. The body's
  // amount is only a request; on a shared multi-seller payment it establishes
  // nothing on its own.
  const authority = await resolveSellerRefundAuthority(req.scope, sellerId, id)
  assertRefundWithinAuthority(authority, req.validatedBody.amount)

  await refundPaymentWorkflow(req.scope).run({
    input: {
      payment_id: id,
      created_by: sellerId,
      ...req.validatedBody,
    },
  })

  const payment = await refetchPayment(req.scope, id, req.queryConfig.fields)

  res.status(200).json({ payment })
}
