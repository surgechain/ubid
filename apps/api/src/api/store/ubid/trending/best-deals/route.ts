import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { respondWithShelf } from "../shelf"

/**
 * GET /store/ubid/trending/best-deals — ranked by genuine discount.
 *
 * The same handler as `/store/ubid/trending?shelf=best_deals`, with the kind
 * fixed. A separate implementation would be a second place for the rules to
 * live, and the one that drifts.
 *
 * ⛔ Only discounts `substantiateDiscount` backs appear, and an offer whose
 * discount cannot be substantiated is ABSENT — not listed without a percentage.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) =>
  respondWithShelf(req, res, "best_deals")
