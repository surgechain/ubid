/**
 * Readers for the scarcity and deal-countdown engine.
 *
 * ⛔ THE RULE THESE READERS EXIST TO KEEP: the server decides what may be said.
 * Nothing here computes a badge, pads a count, infers a discount or invents an
 * end time. A field the API did not send stays absent, and an absent field
 * renders as nothing — never as "0", never as "—", never as "out of stock".
 *
 * Fail closed throughout: an unreachable API, a non-200, a malformed body and a
 * flag that is off all resolve to the same answer — no badges, no shelf, no
 * countdown — because every one of those is "we do not know", and a surface
 * that does not know says nothing.
 *
 * Sources of truth (read before changing anything here):
 *   apps/api/src/api/store/ubid/scarcity/route.ts
 *   apps/api/src/api/store/ubid/deals/ending-soon/route.ts
 *   apps/api/src/api/store/ubid/deals/[id]/countdown/route.ts
 */

const BACKEND_URL = process.env.MEDUSA_BACKEND_URL || "http://localhost:9000"
const PUBLISHABLE_KEY = process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY || ""

/** The most offer ids one scarcity request will speak for (MAX_OFFERS, API side). */
export const MAX_OFFERS = 50

/** What a surface is allowed to say about one offer. Every field is nullable. */
export interface ScarcityBadges {
  /** "Only N left" — present only when real stock is known and low. */
  low_stock: number | null
  /** "N sold in the last 24h" — present only above the server's minimum. */
  sold_24h: number | null
  /** "N people have this in their cart" — same rule. */
  carts_now: number | null
}

export interface OfferScarcityBadges extends ScarcityBadges {
  offer_id: string
  variant_id: string | null
}

export interface ScarcityResponse {
  /** uBid's instant. Countdowns and caches run on this, never on the device. */
  server_now: string
  badges: OfferScarcityBadges[]
  truncated: boolean
  next_cursor: string | null
}

export interface DealCountdownPayload {
  price_list_id: string
  /** The deal's own end time, to the millisecond. */
  ends_at: string
  starts_at: string | null
  /** Stated by the server. A device clock cannot keep a finished deal alive. */
  ended: boolean
  /** Measured against `server_now`, and zero once ended — never negative. */
  remaining_ms: number
}

export interface EndingSoonEntry extends DealCountdownPayload {
  offer_id: string
  /** The price the public reader returns for this offer, in minor units. */
  amount_minor: number
  currency_code: string
  /**
   * The engine does not send these today. They are typed as optional so that a
   * percentage is rendered ONLY if the API one day returns one — a discount is
   * a claim about a price someone could have paid, and the storefront has no
   * standing to compute it.
   */
  was_minor?: number | null
  discount_pct?: number | null
}

export interface EndingSoonResponse {
  enabled: boolean
  server_now: string
  currency_code: string
  window_hours: number
  deals: EndingSoonEntry[]
}

export interface CountdownResponse {
  enabled: boolean
  server_now: string
  countdown: DealCountdownPayload | null
}

/** Flags off, read failed, nothing known: all the same answer. */
export const NO_BADGES: ScarcityBadges = {
  low_stock: null,
  sold_24h: null,
  carts_now: null,
}

const EMPTY_SCARCITY: ScarcityResponse = {
  server_now: "",
  badges: [],
  truncated: false,
  next_cursor: null,
}

const EMPTY_SHELF: EndingSoonResponse = {
  enabled: false,
  server_now: "",
  currency_code: "",
  window_hours: 0,
  deals: [],
}

/**
 * 🔑 THE NULL GATE. Every count on every surface passes through here.
 *
 * `null`, `undefined`, a non-number, a fractional count, zero and anything
 * negative all come back as `null`, and `null` renders nothing. "Only 0 left"
 * on a page that is still selling the item is a lie of a different shape, and a
 * failed read dressed up as a number is the same lie inverted.
 */
export const asCount = (value: unknown): number | null => {
  if (typeof value !== "number") return null
  if (!Number.isFinite(value) || !Number.isInteger(value)) return null
  return value > 0 ? value : null
}

/** Normalise one offer's badges, dropping anything the server did not assert. */
export const badgesOf = (value: unknown): ScarcityBadges => {
  const v = (value ?? {}) as Partial<OfferScarcityBadges>
  return {
    low_stock: asCount(v.low_stock),
    sold_24h: asCount(v.sold_24h),
    carts_now: asCount(v.carts_now),
  }
}

/** True when there is literally nothing the surface may say. */
export const isSilent = (b: ScarcityBadges): boolean =>
  b.low_stock === null && b.sold_24h === null && b.carts_now === null

/**
 * Next's static-render bailout travels as a thrown error. Swallowing it would
 * turn a page that merely needs dynamic rendering into a page that silently
 * shows no badges, so it is re-thrown and only real failures are absorbed.
 */
const rethrowIfBailout = (e: unknown): void => {
  const digest = (e as { digest?: unknown } | null)?.digest
  if (typeof digest === "string" && digest.includes("DYNAMIC_SERVER_USAGE")) {
    throw e
  }
}

const get = async <T>(
  path: string,
  fallback: T,
  init: RequestInit & { next?: { revalidate?: number; tags?: string[] } }
): Promise<T> => {
  try {
    const res = await fetch(`${BACKEND_URL}${path}`, {
      ...init,
      headers: { "x-publishable-api-key": PUBLISHABLE_KEY },
    })
    if (!res.ok) return fallback
    const body = (await res.json()) as T | null
    return body ?? fallback
  } catch (e) {
    rethrowIfBailout(e)
    return fallback
  }
}

/**
 * Scarcity badges for up to MAX_OFFERS offers, in one request.
 *
 * Counts are real reads of inventory, orders and carts, so they are allowed to
 * be a minute stale — a stale true number is still a true number. They are not
 * allowed to be invented, which is why a failure returns no badges at all.
 */
export const getScarcityByOffer = async (
  offerIds: string[],
  revalidate = 60
): Promise<Map<string, ScarcityBadges>> => {
  const ids = Array.from(
    new Set(offerIds.filter((id): id is string => typeof id === "string" && id.length > 0))
  ).slice(0, MAX_OFFERS)
  const out = new Map<string, ScarcityBadges>()
  if (!ids.length) return out

  const body = await get<ScarcityResponse>(
    `/store/ubid/scarcity?offer_id=${ids.map(encodeURIComponent).join(",")}`,
    EMPTY_SCARCITY,
    { next: { revalidate, tags: ["ubid-scarcity"] } }
  )
  for (const row of body.badges ?? []) {
    if (row?.offer_id) out.set(String(row.offer_id), badgesOf(row))
  }
  return out
}

/** The same question asked through the product door, for a product page. */
export const getScarcityForProduct = async (
  productId: string,
  revalidate = 60
): Promise<OfferScarcityBadges[]> => {
  if (!productId) return []
  const body = await get<ScarcityResponse>(
    `/store/ubid/scarcity?product_id=${encodeURIComponent(productId)}`,
    EMPTY_SCARCITY,
    { next: { revalidate, tags: ["ubid-scarcity"] } }
  )
  return (body.badges ?? [])
    .filter((row) => Boolean(row?.offer_id))
    .map((row) => ({
      offer_id: String(row.offer_id),
      variant_id: row.variant_id ? String(row.variant_id) : null,
      ...badgesOf(row),
    }))
}

/**
 * The "deals ending soon" shelf.
 *
 * Uncached on purpose: `server_now` is the instant every countdown on the shelf
 * is measured against, and a cached instant is a countdown that finishes late.
 */
export const getDealsEndingSoon = async (
  currencyCode: string
): Promise<EndingSoonResponse> => {
  const cur = (currencyCode || "").trim().toLowerCase()
  if (!cur) return EMPTY_SHELF
  return get<EndingSoonResponse>(
    `/store/ubid/deals/ending-soon?currency_code=${encodeURIComponent(cur)}`,
    EMPTY_SHELF,
    { cache: "no-store" }
  )
}

/** One deal's countdown, by `price_list.id`. Null means nothing to render. */
export const getDealCountdown = async (
  priceListId: string
): Promise<CountdownResponse | null> => {
  if (!priceListId) return null
  const body = await get<CountdownResponse | null>(
    `/store/ubid/deals/${encodeURIComponent(priceListId)}/countdown`,
    null,
    { cache: "no-store" }
  )
  return body?.enabled && body.countdown ? body : null
}

/**
 * Minor units to the major units `convertToLocale` formats.
 *
 * The API builds `amount_minor` as `round(amount * 100)`; dividing by the same
 * 100 recovers exactly the number it started from. This mirrors the server's
 * own convention rather than inventing a second one.
 */
export const majorUnits = (amountMinor: number): number => amountMinor / 100
