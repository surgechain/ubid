/**
 * F-31 · Seller shipping origin, Philippine address model.
 *
 * At audit the seller table had no address columns at all and the only
 * addresses in the system were five European warehouses. A waybill cannot be
 * created without a real pickup point, so this is the difference between an
 * adapter that compiles and one that can be used.
 *
 * The hierarchy is four levels — region / province / city or municipality /
 * barangay. Indonesia's is three. An adapter written against the Indonesian
 * shape drops the barangay, which is the level a PH courier actually routes
 * the last mile on, so the address would look complete and misdeliver.
 */

import type { Destination, PickupOrigin, Serviceability } from "./types"

export class InvalidOrigin extends Error {
  readonly missing: string[]
  constructor(missing: string[], detail?: string) {
    super(`pickup origin is not usable — missing: ${missing.join(", ")}${detail ? ` (${detail})` : ""}`)
    this.name = "InvalidOrigin"
    this.missing = missing
  }
}

/**
 * A destination that cannot be routed.
 *
 * Distinct from `InvalidOrigin` so a refusal says which END of the route is
 * unusable. "missing: barangay" on its own sent an operator to the seller's
 * pickup address when the problem was the buyer's.
 */
export class InvalidDestination extends Error {
  readonly missing: string[]
  constructor(missing: string[], detail?: string) {
    super(
      `destination is not usable — missing: ${missing.join(", ")}` +
      `${detail ? ` (${detail})` : ""}`
    )
    this.name = "InvalidDestination"
    this.missing = missing
  }
}

export class OriginNotServiceable extends Error {
  constructor(seller_id: string, state: Serviceability, reason?: string | null) {
    super(`seller ${seller_id} origin is ${state}${reason ? `: ${reason}` : ""}`)
    this.name = "OriginNotServiceable"
  }
}

/** Fields every PH pickup point must carry. */
const PH_REQUIRED = [
  "contact_name", "contact_phone", "region", "province",
  "city_municipality", "barangay", "street_address", "postal_code",
] as const

const blank = (v: unknown) => typeof v !== "string" || v.trim().length === 0

export function missingOriginFields(o: Partial<PickupOrigin>): string[] {
  const country = (o.country_code ?? "ph").toLowerCase()
  const required = country === "ph"
    ? PH_REQUIRED
    : PH_REQUIRED.filter((f) => f !== "barangay")
  return required.filter((f) => blank(o[f]))
}

/**
 * PH postal codes are exactly four digits. Checked because a malformed one is
 * accepted by every carrier's form and then fails at the sorting hub, days
 * later, with the parcel already in the network.
 */
export function isValidPhPostalCode(code: unknown): boolean {
  return typeof code === "string" && /^\d{4}$/.test(code.trim())
}

/**
 * A contactable PH number. Couriers phone the sender to arrange pickup and the
 * recipient before delivery; an unreachable number is a failed delivery with
 * extra steps. Accepts 09XXXXXXXXX, +639XXXXXXXXX, 639XXXXXXXXX, and landlines
 * with an area code.
 */
export function isValidPhPhone(phone: unknown): boolean {
  if (typeof phone !== "string") return false
  const digits = phone.replace(/[\s()-]/g, "")
  if (/^(?:\+?63|0)9\d{9}$/.test(digits)) return true
  return /^(?:\+?63|0)[2-8]\d{6,9}$/.test(digits)
}

export function validateOrigin(o: Partial<PickupOrigin>): {
  ok: boolean; missing: string[]; reason?: string
} {
  const missing = missingOriginFields(o)
  if (missing.length > 0) return { ok: false, missing }
  const country = (o.country_code ?? "ph").toLowerCase()
  if (country === "ph") {
    if (!isValidPhPostalCode(o.postal_code)) {
      return { ok: false, missing: ["postal_code"], reason: "PH postal codes are four digits" }
    }
    if (!isValidPhPhone(o.contact_phone)) {
      return { ok: false, missing: ["contact_phone"], reason: "not a reachable PH number" }
    }
  }
  return { ok: true, missing: [] }
}

/**
 * The same checks, applied to the other end of the route.
 *
 * 🔑 A destination needs a REGION, like an origin does. `Destination.region`
 * used to be declared optional while this function required it, so the type
 * promised something the gate refused; the type was corrected (see
 * `Destination.region` in types.ts) rather than this check relaxed, because a
 * PH courier sorts on the region and an address missing it is one a hub cannot
 * route. The runtime check stays regardless: this takes a `Partial`, and an
 * address arriving as JSON is not constrained by any declaration.
 */
export function validateDestination(d: Partial<Destination>): {
  ok: boolean; missing: string[]; reason?: string
} {
  return validateOrigin({ ...(d as Partial<PickupOrigin>), seller_id: "n/a" })
}

/**
 * The destination half of the fail-closed gate.
 *
 * `assertOriginUsable` has always guarded where a parcel is COLLECTED. This
 * guards where it is DELIVERED, and it belongs on the same path for the same
 * reason: a waybill names both ends, and a carrier handed a destination with no
 * barangay prints a label a rider cannot complete — after the booking has been
 * paid for and the box is in the network.
 *
 * There is no serviceability argument here, deliberately. Coverage of a route
 * is a carrier's answer about an ORIGIN (that is what `verifyPickupAddress`
 * records against a pickup address); this is only the question of whether the
 * address is routable at all, which is answerable locally and must be answered
 * before a carrier is asked anything.
 */
export function assertDestinationUsable(
  destination: Partial<Destination> | null | undefined
): asserts destination is Destination {
  if (!destination) {
    throw new InvalidDestination(["destination"], "the shipment has no destination")
  }
  const v = validateDestination(destination)
  if (!v.ok) throw new InvalidDestination(v.missing, v.reason)
}

/**
 * The fail-closed gate. A seller without a valid, carrier-confirmed origin
 * cannot have a shipment booked.
 *
 * UNKNOWN is refused as firmly as NOT_SERVICEABLE. "We have not checked" is
 * not "it is fine" — that is the same rule the payments lane applies to an
 * unrecognised provider status, and for the same reason: absence of
 * information is not permission.
 */
export function assertOriginUsable(
  seller_id: string,
  origin: Partial<PickupOrigin> | null | undefined,
  serviceability: Serviceability | null | undefined,
  reason?: string | null
): asserts origin is PickupOrigin {
  if (!origin) {
    throw new InvalidOrigin(["origin"], `seller ${seller_id} has no pickup address`)
  }
  const v = validateOrigin(origin)
  if (!v.ok) throw new InvalidOrigin(v.missing, v.reason)
  if (serviceability !== "SERVICEABLE") {
    throw new OriginNotServiceable(seller_id, serviceability ?? "UNKNOWN", reason)
  }
}

/** Normalised for carrier submission: trimmed, collapsed, country lower-cased. */
export function normalizeOrigin(o: PickupOrigin): PickupOrigin {
  const t = (s: string) => s.trim().replace(/\s+/g, " ")
  return {
    ...o,
    contact_name: t(o.contact_name),
    contact_phone: o.contact_phone.replace(/[\s()-]/g, ""),
    country_code: (o.country_code ?? "ph").toLowerCase(),
    region: t(o.region),
    province: t(o.province),
    city_municipality: t(o.city_municipality),
    barangay: t(o.barangay),
    street_address: t(o.street_address),
    postal_code: o.postal_code.trim(),
    landmark: o.landmark ? t(o.landmark) : o.landmark,
  }
}
