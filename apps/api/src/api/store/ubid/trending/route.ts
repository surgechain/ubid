import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { respondWithShelf } from "./shelf"

/**
 * GET /store/ubid/trending — what is really moving in the last 24 hours.
 *
 * `?shelf=best_deals` switches the ranking key to a substantiated discount;
 * `/store/ubid/trending/best-deals` is the same thing under its own path.
 *
 * ⛔ Real data only: see `shelf.ts` and `lib/ubid-trending`. A quiet catalogue
 * gets a short shelf or an empty one, and nothing here pads it.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) =>
  respondWithShelf(req, res)
