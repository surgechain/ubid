/** Shared shipping types (ADR-010). Carrier-agnostic by construction. */

export type ShippableState = "INCOMPLETE" | "SHIPPABLE" | "NOT_SHIPPABLE" | "DIGITAL"
export type DimensionSource = "UNSET" | "SELLER" | "IMPORT_SHOPIFY" | "IMPORT_CSV" | "ADMIN"
export type PackageType = "BOX" | "POLYBAG" | "ENVELOPE" | "TUBE" | "PALLET"

/** The uBid shipment lifecycle. Carrier vocabularies map INTO this, never out. */
export type ShipmentState =
  | "DRAFT" | "BOOKING" | "BOOKED" | "PICKED_UP" | "IN_TRANSIT"
  | "OUT_FOR_DELIVERY" | "DELIVERED" | "FAILED_DELIVERY"
  | "RETURNING" | "RETURNED" | "CANCELLED" | "LOST" | "UNKNOWN"

export type Serviceability = "UNKNOWN" | "SERVICEABLE" | "NOT_SERVICEABLE" | "RESTRICTED"

export interface VariantShipping {
  /**
   * The measurement's owner. Two sellers ship the same variant in different
   * boxes, so the parcel a carrier rates is per-seller, not per-variant.
   */
  seller_id: string
  variant_id: string
  weight_grams: number | null
  length_mm: number | null
  width_mm: number | null
  height_mm: number | null
  package_type: PackageType
  shippable_state: ShippableState
  source: DimensionSource
  source_ref?: string | null
}

/** A parcel is what a carrier actually rates. Integer units, always. */
export interface Parcel {
  weight_grams: number
  length_mm: number
  width_mm: number
  height_mm: number
  /** max(actual, volumetric) — what the carrier bills. */
  chargeable_weight_grams: number
}

export interface PickupOrigin {
  id?: string
  seller_id: string
  contact_name: string
  contact_phone: string
  country_code: string
  region: string
  province: string
  city_municipality: string
  barangay: string
  street_address: string
  postal_code: string
  landmark?: string | null
}

export interface Destination {
  country_code: string
  /**
   * 🔑 REQUIRED, not optional — the type now says what the gate has always
   * enforced.
   *
   * `validateDestination` refuses a destination without a region (it is in
   * `PH_REQUIRED`), while this field was declared `region?: string | null`.
   * A caller reading the type built a destination with no region, compiled
   * cleanly, and was refused at the booking gate — the contradiction was
   * discovered at runtime, per booking, instead of at the keyboard.
   *
   * The contradiction is resolved towards the STRICTER side on purpose. The
   * other direction — teaching the validator to accept an absent region — would
   * weaken a fail-closed gate on a routing level a PH courier actually sorts
   * on, to make a type comfortable. `PickupOrigin.region` is already required
   * for exactly the same reason, so the two halves of a route now agree.
   *
   * `validateDestination` still takes a `Partial<Destination>` and still
   * refuses a missing region at runtime: an address arriving as JSON out of a
   * request body or a JSONB column is not bound by this declaration, so the
   * type is the compile-time half of the rule, never a substitute for it.
   */
  region: string
  province: string
  city_municipality: string
  barangay: string
  street_address: string
  postal_code: string
  contact_name: string
  contact_phone: string
}

export interface Quote {
  carrier: string
  service_code: string
  service_name: string
  amount_minor: number
  currency_code: string
  /** True when this did NOT come from a live carrier rating call. */
  is_fallback: boolean
  estimated_days_min?: number
  estimated_days_max?: number
  cod_supported: boolean
}

export interface Booking {
  carrier: string
  awb: string
  label_ref?: string | null
  charged_amount_minor?: number | null
  charged_weight_grams?: number | null
}

/**
 * The narrow slice of a Knex connection this lane uses.
 *
 * Declared so new code can take a connection without widening to `any`, while
 * staying structurally satisfied by both Medusa's pg connection and the plain
 * `pg` client wrapper the database-backed suites pass in.
 */
export interface SqlRunner {
  raw<R = Record<string, unknown>>(
    sql: string,
    bindings?: Record<string, unknown>
  ): Promise<{ rows: R[] }>
}

/** A stored pickup address, as the table holds it. */
export interface PickupAddressRow extends PickupOrigin {
  id: string
  label: string | null
  serviceability: Serviceability
  serviceability_reason: string | null
  is_default: boolean
  verified_at: string | null
}

export interface TrackingEvent {
  carrier: string
  carrier_event_id: string
  awb: string
  raw_status: string
  occurred_at?: string | null
  payload: Record<string, unknown>
}
