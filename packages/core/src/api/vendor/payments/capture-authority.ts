import { MedusaError } from "@medusajs/framework/utils"

/**
 * Capture authority on a shared marketplace payment (ADR-008, F-25 ruling).
 *
 * A multi-seller cart has ONE payment collection. Capturing it moves the whole
 * buyer payment, across every seller on the cart. That is platform payment
 * orchestration, not a seller action, and owning one child order confers no
 * authority over the parent payment.
 *
 * A seller's authority is exactly three things, and capture is not among them:
 *   - their own economic allocation, recorded in the uBid ledger
 *   - refunds within that allocation (see refund-authority.ts)
 *   - payout eligibility derived from their ledger balance
 *
 * Note what this deliberately does NOT do: it does not cap a seller's capture
 * to their own share. The provider operation captures the SHARED payment, so a
 * capped amount would still be the seller causing the whole cart's money to
 * move -- a smaller number applied to somebody else's payment. Capping would
 * make the endpoint look scoped while leaving the authority defect intact.
 *
 * Platform capture remains available and unchanged through:
 *   - `POST /admin/payments/:id/capture` (Medusa admin authority)
 *   - `processPaymentWorkflow`, driven by the provider webhook
 *
 * If partial provider capture is ever proven to map safely onto seller-specific
 * economic ownership, that is a separate design, not a relaxation of this rule.
 */
export const assertSellerMayNotCapture = (sellerId: string, paymentId: string): never => {
  throw new MedusaError(
    MedusaError.Types.NOT_ALLOWED,
    `Seller ${sellerId} may not capture payment ${paymentId}. Capturing a shared marketplace payment moves every seller's portion, so it is platform authority. A seller's authority covers their own allocation, refunds within it, and payout eligibility.`
  )
}
