import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sellerIdFrom } from "../../../../lib/ubid-import/seller"
import { assertOwnsOffer } from "../../../../lib/ubid-bargain/mandate"

/**
 * GET /vendor/bargaining-mandate/history
 *
 * A merchant-readable activity log. Mandate versions are immutable, so the
 * history is simply the version chain read back in plain language — the seller
 * never has to think about versions to understand what changed.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = sellerIdFrom(req)
  if (!sellerId) return res.status(400).json({ message: "x-seller-id header is required for vendor routes" })
  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const offerId = (req.query.offer_id as string) || null
  try { await assertOwnsOffer(knex, sellerId, offerId) }
  catch (e: any) { return res.status(e?.status ?? 404).json({ message: e?.message ?? "Listing not found" }) }

  const { rows } = await knex.raw(
    `SELECT id, version, authority_mode, status, floor_amount, floor_percent,
            counter_ttl_minutes, created_at
       FROM ubid_bargaining_mandate
      WHERE seller_id = :s AND ${offerId ? "offer_id = :o" : "offer_id IS NULL"}
      ORDER BY version DESC LIMIT 25`, { s: sellerId, o: offerId })

  const entries: Array<{ at: string; what: string }> = []
  for (let i = 0; i < rows.length; i++) {
    const cur = rows[i]
    const prev = rows[i + 1]
    const what: string[] = []
    if (!prev) {
      what.push("Bargaining settings created")
    } else {
      const wasOn = prev.authority_mode !== "none"
      const isOn = cur.authority_mode !== "none"
      if (!wasOn && isOn) what.push("Enabled automated bargaining")
      if (wasOn && !isOn) what.push("Turned off automated bargaining")
      if (String(prev.floor_amount) !== String(cur.floor_amount) ||
          String(prev.floor_percent) !== String(cur.floor_percent)) {
        what.push("Changed minimum price")
      }
      if (prev.counter_ttl_minutes !== cur.counter_ttl_minutes) {
        what.push(`Counter offers now valid for ${cur.counter_ttl_minutes} minutes`)
      }
      if (prev.status !== cur.status) {
        what.push(cur.status === "paused" ? "Paused automated bargaining" : "Resumed automated bargaining")
      }
      if (!what.length) what.push("Settings updated")
    }
    entries.push({ at: cur.created_at, what: what.join(" · ") })
  }
  res.json({ history: entries })
}
