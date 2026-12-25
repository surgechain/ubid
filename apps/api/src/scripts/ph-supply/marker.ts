/**
 * F-32 · The marker carried by every object the PH supply provisioner creates.
 *
 * Two kinds of data already live in this database and neither may be confused
 * with the other or with production supply: the European demo catalogue seeded
 * by `seed.ts`, and the Philippine fixture supply added beside it. The marker
 * is a single literal string, so one grep finds every row, and it is written in
 * four independent places per object — a visible name prefix, an indexed
 * `external_id`/`handle`, `metadata`, and a row in `ubid_fixture_object` — so
 * losing one of them does not lose the attribution.
 */

export const PH_FIXTURE_MARKER = "UBID-PH-FIXTURE-F32-DO-NOT-USE"
export const PH_FIXTURE_CARD = "F-32"
export const PH_FIXTURE_NAME_PREFIX = "[PH-FIXTURE]"
export const PH_FIXTURE_HANDLE_PREFIX = "ph-fixture-"
export const PH_FIXTURE_SKU_PREFIX = "PHFIXTURE-"
export const PH_FIXTURE_EMAIL_DOMAIN = "ph-fixture.ubid.test"

export type FixtureObjectKind =
  | "SELLER"
  | "MEMBER"
  | "PRODUCT"
  | "VARIANT"
  | "OFFER"
  | "PRICE"
  | "PICKUP_ADDRESS"
  | "STOCK_LOCATION"
  | "VARIANT_SHIPPING"
  | "SHIPPING_OPTION"
  | "SERVICE_ZONE"
  | "FULFILLMENT_SET"

export interface FixtureMetadata {
  ubid_fixture: string
  ubid_fixture_card: string
  ubid_fixture_batch: string
  ubid_is_production_supply: false
}

export const fixtureMetadata = (batchRef: string): FixtureMetadata => ({
  ubid_fixture: PH_FIXTURE_MARKER,
  ubid_fixture_card: PH_FIXTURE_CARD,
  ubid_fixture_batch: batchRef,
  ubid_is_production_supply: false,
})

export const markedName = (name: string) => `${PH_FIXTURE_NAME_PREFIX} ${name}`

export const markedExternalId = (kind: FixtureObjectKind, slug: string) =>
  `${PH_FIXTURE_MARKER}:${kind.toLowerCase()}:${slug}`

export const markedHandle = (slug: string) =>
  `${PH_FIXTURE_HANDLE_PREFIX}${slug}`

export const markedSku = (parts: string[]) =>
  `${PH_FIXTURE_SKU_PREFIX}${parts.join("-").toUpperCase()}`

export const markedEmail = (slug: string) =>
  `${slug}@${PH_FIXTURE_EMAIL_DOMAIN}`

export const isMarked = (value: unknown): boolean =>
  typeof value === "string" && value.includes(PH_FIXTURE_MARKER)

/**
 * Display names carry the short visible prefix rather than the full marker,
 * because a storefront name is read by people. The full marker always sits
 * alongside it on `external_id`, `description` and `metadata`.
 */
export const isNameMarked = (value: unknown): boolean =>
  typeof value === "string" && value.startsWith(PH_FIXTURE_NAME_PREFIX)

export const batchRef = (stamp: string) => `${PH_FIXTURE_MARKER}@${stamp}`
