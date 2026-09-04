import { newId } from "../ubid-proposals/repo"
import type { Mandate } from "./types"

/** Platform bounds. A seller may tune inside these; they may not escape them. */
export const BOUNDS = {
  max_rounds: [1, 5],
  counter_ttl_minutes: [5, 240],
  entitlement_ttl_hours: [1, 168],
} as const

const clamp = (v: number, [lo, hi]: readonly [number, number]) =>
  Math.min(Math.max(Math.round(v), lo), hi)

/**
 * A seller may only configure listings they own.
 *
 * Without this, a seller could create a mandate scoped to someone else's
 * listing. It would never be consulted — authority is resolved from the offer's
 * OWN seller — but writing policy against another merchant's listing is not
 * something the API should accept, and a stray row is a trap for anyone reading
 * the table later.
 */
export const assertOwnsOffer = async (
  knex: any, sellerId: string, offerId: string | null
): Promise<void> => {
  if (!offerId) return
  const { rows } = await knex.raw(
    `SELECT seller_id FROM offer WHERE id = :o AND deleted_at IS NULL`, { o: offerId })
  if (!rows.length || rows[0].seller_id !== sellerId) {
    const err: any = new Error("Listing not found")
    err.status = 404
    throw err
  }
}

/** Most specific first: this listing, then the seller's default. */
export const resolveMandate = async (
  knex: any, sellerId: string, offerId: string
): Promise<Mandate | null> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_bargaining_mandate
      WHERE seller_id = :s AND status <> 'superseded'
        AND (offer_id = :o OR offer_id IS NULL)
      ORDER BY offer_id NULLS LAST LIMIT 1`, { s: sellerId, o: offerId })
  return rows[0] ?? null
}

export const currentMandate = async (
  knex: any, sellerId: string, offerId: string | null
): Promise<Mandate | null> => {
  const { rows } = await knex.raw(
    `SELECT * FROM ubid_bargaining_mandate
      WHERE seller_id = :s AND status <> 'superseded'
        AND ${offerId ? "offer_id = :o" : "offer_id IS NULL"}
      LIMIT 1`, { s: sellerId, o: offerId })
  return rows[0] ?? null
}

/**
 * Editing a mandate NEVER mutates it: it supersedes it with a new version.
 * A negotiation already under way stays pinned to the version it began with, so
 * a seller changing their mind cannot rewrite a negotiation in flight — and an
 * outstanding counter uBid already made is honoured until it lapses.
 */
export const putMandate = async (
  knex: any,
  seller_id: string,
  offer_id: string | null,
  patch: Record<string, any>,
  actorId: string | null
): Promise<Mandate> => {
  const prev = await currentMandate(knex, seller_id, offer_id)

  const merged: Record<string, any> = {
    policy_kind: "GROSS_PRICE",
    authority_mode: prev?.authority_mode ?? "none",
    floor_amount: prev?.floor_amount ?? null,
    floor_percent: prev?.floor_percent ?? null,
    accept_at_or_above: prev?.accept_at_or_above ?? null,
    accept_percent: prev?.accept_percent ?? null,
    max_rounds: prev?.max_rounds ?? 3,
    counter_ttl_minutes: prev?.counter_ttl_minutes ?? 30,
    entitlement_ttl_hours: prev?.entitlement_ttl_hours ?? 24,
    min_stock_to_bargain: prev?.min_stock_to_bargain ?? 1,
    max_live_entitlements: prev?.max_live_entitlements ?? 5,
    bargain_during_promotion: prev?.bargain_during_promotion ?? true,
    counter_low_offers: prev?.counter_low_offers ?? true,
    max_open_per_buyer: prev?.max_open_per_buyer ?? 1,
    cooldown_minutes: prev?.cooldown_minutes ?? 60,
    max_per_buyer_per_day: prev?.max_per_buyer_per_day ?? 10,
    status: prev?.status ?? "active",
  }
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined && k in merged) merged[k] = v
  }

  merged.max_rounds = clamp(Number(merged.max_rounds), BOUNDS.max_rounds)
  merged.counter_ttl_minutes = clamp(Number(merged.counter_ttl_minutes), BOUNDS.counter_ttl_minutes)
  merged.entitlement_ttl_hours = clamp(Number(merged.entitlement_ttl_hours), BOUNDS.entitlement_ttl_hours)

  if (merged.policy_kind === "NET_MARGIN") {
    throw new Error("NET_MARGIN policies are not available: there is no cost basis to compute them from")
  }
  const floor = merged.floor_amount != null ? Number(merged.floor_amount) : null
  const accept = merged.accept_at_or_above != null ? Number(merged.accept_at_or_above) : null
  if (floor != null && accept != null && floor > accept) {
    throw new Error("The lowest price you will accept cannot be higher than the price you auto-accept at")
  }

  // A THRESHOLD IS NOT DELEGATION: authority only ever changes when the caller
  // explicitly says so, and the grant is stamped.
  const grantingNow = patch.authority_mode !== undefined &&
    patch.authority_mode !== "none" && (prev?.authority_mode ?? "none") === "none"

  if (prev) {
    await knex.raw(`UPDATE ubid_bargaining_mandate SET status='superseded', updated_at=now() WHERE id=:id`,
      { id: prev.id })
  }
  const id = newId("bmand")
  const cols = Object.keys(merged)
  const { rows } = await knex.raw(
    `INSERT INTO ubid_bargaining_mandate
       (id, seller_id, offer_id, version, supersedes_id, granted_at, granted_by, ${cols.join(", ")})
     VALUES (:id, :s, :o, :v, :prev,
             ${grantingNow ? "now()" : ":granted_at"}, ${grantingNow ? ":actor" : ":granted_by"},
             ${cols.map((c) => `:${c}`).join(", ")})
     RETURNING *`,
    {
      id, s: seller_id, o: offer_id, v: (prev?.version ?? 0) + 1, prev: prev?.id ?? null,
      granted_at: (prev as any)?.granted_at ?? null, granted_by: (prev as any)?.granted_by ?? null,
      actor: actorId, ...merged,
    })
  return rows[0]
}

/** Pausing stops NEW negotiations. It never revokes an accepted entitlement. */
export const setPaused = async (
  knex: any, sellerId: string, offerId: string | null, paused: boolean
) => {
  await knex.raw(
    `UPDATE ubid_bargaining_mandate SET status = :st, updated_at = now()
      WHERE seller_id = :s AND status <> 'superseded'
        AND ${offerId ? "offer_id = :o" : "offer_id IS NULL"}`,
    { st: paused ? "paused" : "active", s: sellerId, o: offerId })
}

/** What the SELLER may see. The buyer-facing layer never receives this object. */
export const sellerView = (m: Mandate | null) => m && ({
  id: m.id, version: m.version, offer_id: m.offer_id,
  enabled: m.authority_mode !== "none", authority_mode: m.authority_mode,
  status: m.status,
  lowest_price_i_accept: m.floor_amount != null ? Number(m.floor_amount) : null,
  auto_accept_at: m.accept_at_or_above != null ? Number(m.accept_at_or_above) : null,
  max_rounds: m.max_rounds,
  counter_ttl_minutes: m.counter_ttl_minutes,
  entitlement_ttl_hours: m.entitlement_ttl_hours,
  max_live_entitlements: m.max_live_entitlements,
  bargain_during_promotion: m.bargain_during_promotion,
})
