import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { sellerIdFrom } from "../../../../lib/ubid-import/seller"
import { browseOpenPosts } from "../../../../lib/ubid-wanted/repo"
import { WantedRejected } from "../../../../lib/ubid-wanted/validate"
import type { SqlRunner } from "../../../../lib/ubid-wanted/types"

/**
 * D-1 · GET /vendor/wanted/posts — the open board, as a seller may see it.
 *
 * 🔒 Two omissions are load-bearing, and both are enforced in the query rather
 * than by trimming this response:
 *
 *   * the buyer's `customer_id` is not selected at all. A seller who has it can
 *     take the conversation off uBid, and the board stops producing the demand
 *     and supply-intelligence signal that is the whole reason D-1 exists;
 *   * nothing about another seller's response is selected. `you_responded`
 *     reflects this seller's own row only. There is deliberately no count of
 *     rival responses and no best-price field — see the competitor-visibility
 *     ruling in ops/migrations/2026-12-25-ubid-wanted.sql.
 *
 * The buyer's BUDGET is shown, because the buyer published it on purpose: it is
 * the figure that tells a seller whether answering is worth their time.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) {
    return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  }
  const sql = req.scope.resolve<SqlRunner>(ContainerRegistrationKeys.PG_CONNECTION)

  const str = (v: unknown): string | null =>
    typeof v === "string" && v.trim().length > 0 ? v.trim() : null
  const limit = Number(req.query.limit)

  try {
    const posts = await browseOpenPosts(sql, sellerId, {
      department_id: str(req.query.department_id),
      category_id: str(req.query.category_id),
      currency_code: str(req.query.currency_code)?.toLowerCase() ?? null,
      limit: Number.isFinite(limit) ? limit : undefined,
    })
    res.json({
      wanted_posts: posts,
      count: posts.length,
      visibility:
        "You see open posts and your own response. Other sellers' responses, " +
        "their prices and their number are not disclosed.",
    })
  } catch (e) {
    if (e instanceof WantedRejected) {
      return res.status(400).json({ message: e.message, fields: e.fields })
    }
    throw e
  }
}
