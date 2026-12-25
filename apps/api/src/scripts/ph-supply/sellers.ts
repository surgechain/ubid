/**
 * F-32 · The Philippine sellers the provisioner creates.
 *
 * Every one is `currency_code = php` with a pickup address expressed in the
 * four-level Philippine hierarchy. The province level is never written here —
 * only an ISO 3166-2:PH code, resolved against the repository's existing copy
 * of the 77 subdivisions. `PH-00` is NCR, which has no province.
 *
 * Addresses are deliberately spread across Luzon, the Visayas and Mindanao: a
 * PH lane proven only against Metro Manila origins proves island-group
 * transfers no better than a Berlin origin proved PH domestic delivery.
 *
 * Contact numbers are valid PH mobile shapes on a fixture block and the email
 * domain is under the reserved `.test` TLD, so neither can reach a real person.
 */

import { resolveLocality, type PhLocality } from "./provinces"

export interface PackingProfile {
  package_type: "BOX" | "POLYBAG" | "ENVELOPE"
  added_grams: number
  added_length_mm: number
  added_width_mm: number
  added_height_mm: number
  note: string
}

export interface PhSellerFixture {
  slug: string
  name: string
  first_name: string
  last_name: string
  contact_name: string
  contact_phone: string
  street_address: string
  landmark: string
  locality: PhLocality
  packing: PackingProfile
  description: string
}

const seller = (
  input: Omit<PhSellerFixture, "locality"> & {
    locality: Parameters<typeof resolveLocality>[0]
  }
): PhSellerFixture => ({ ...input, locality: resolveLocality(input.locality) })

export const PH_SELLERS: readonly PhSellerFixture[] = [
  seller({
    slug: "bagumbayan-trading",
    name: "Bagumbayan Trading",
    first_name: "Noel",
    last_name: "Rivera",
    contact_name: "Noel Rivera",
    contact_phone: "09171000101",
    street_address: "118 E. Rodriguez Jr. Avenue",
    landmark: "Beside the Bagumbayan barangay hall",
    locality: {
      iso_province_code: "PH-00",
      region: "National Capital Region",
      city_municipality: "Quezon City",
      barangay: "Bagumbayan",
      postal_code: "1110",
    },
    packing: {
      package_type: "BOX",
      added_grams: 110,
      added_length_mm: 20,
      added_width_mm: 20,
      added_height_mm: 15,
      note: "Single-wall corrugated box with shredded void fill",
    },
    description:
      "Quezon City general merchandise stall shipping from an NCR pickup point.",
  }),
  seller({
    slug: "dasmarinas-household",
    name: "Dasmarinas Household Supply",
    first_name: "Maricel",
    last_name: "Bautista",
    contact_name: "Maricel Bautista",
    contact_phone: "09181000202",
    street_address: "Block 7 Lot 14, Aguinaldo Highway",
    landmark: "Across the Burol public market",
    locality: {
      iso_province_code: "PH-CAV",
      region: "CALABARZON",
      city_municipality: "Dasmarinas",
      barangay: "Burol",
      postal_code: "4114",
    },
    packing: {
      package_type: "BOX",
      added_grams: 150,
      added_length_mm: 25,
      added_width_mm: 25,
      added_height_mm: 20,
      note: "Double-wall box for appliances and glass, with corner pads",
    },
    description:
      "Cavite household and kitchen supplier serving CALABARZON and Metro Manila.",
  }),
  seller({
    slug: "angeles-tools",
    name: "Angeles Tool Depot",
    first_name: "Ferdinand",
    last_name: "Sison",
    contact_name: "Ferdinand Sison",
    contact_phone: "09191000303",
    street_address: "2F Unit 5, Malabanias Road",
    landmark: "Two blocks from the Balibago rotonda",
    locality: {
      iso_province_code: "PH-PAM",
      region: "Central Luzon",
      city_municipality: "Angeles",
      barangay: "Balibago",
      postal_code: "2009",
    },
    packing: {
      package_type: "BOX",
      added_grams: 210,
      added_length_mm: 30,
      added_width_mm: 25,
      added_height_mm: 25,
      note: "Heavy-duty box with edge protectors for hand and power tools",
    },
    description:
      "Pampanga hardware and tool dealer shipping from Central Luzon.",
  }),
  seller({
    slug: "mandaue-electronics",
    name: "Mandaue Electronics Hub",
    first_name: "Joel",
    last_name: "Alcantara",
    contact_name: "Joel Alcantara",
    contact_phone: "09201000404",
    street_address: "Ground Floor, 221 A.S. Fortuna Street",
    landmark: "Beside the Tipolo chapel",
    locality: {
      iso_province_code: "PH-CEB",
      region: "Central Visayas",
      city_municipality: "Mandaue",
      barangay: "Tipolo",
      postal_code: "6014",
    },
    packing: {
      package_type: "BOX",
      added_grams: 130,
      added_length_mm: 25,
      added_width_mm: 20,
      added_height_mm: 20,
      note: "Anti-static bag inside a corrugated box with foam sheet",
    },
    description:
      "Cebu electronics and accessories dealer shipping from Mandaue.",
  }),
  seller({
    slug: "molo-provisions",
    name: "Molo Provisions",
    first_name: "Ana",
    last_name: "Gregorio",
    contact_name: "Ana Gregorio",
    contact_phone: "09211000505",
    street_address: "Door 3, 88 Avanceña Street",
    landmark: "Near the Molo plaza",
    locality: {
      iso_province_code: "PH-ILI",
      region: "Western Visayas",
      city_municipality: "Iloilo City",
      barangay: "Molo",
      postal_code: "5000",
    },
    packing: {
      package_type: "BOX",
      added_grams: 95,
      added_length_mm: 20,
      added_width_mm: 15,
      added_height_mm: 15,
      note: "Food-grade liner inside a corrugated box",
    },
    description:
      "Iloilo grocery and pantry supplier shipping from Western Visayas.",
  }),
  seller({
    slug: "buhangin-outdoors",
    name: "Buhangin Outdoors",
    first_name: "Rommel",
    last_name: "Dizon",
    contact_name: "Rommel Dizon",
    contact_phone: "09221000606",
    street_address: "Km 7, Lanang Diversion Road",
    landmark: "Opposite the Buhangin covered court",
    locality: {
      iso_province_code: "PH-DAS",
      region: "Davao Region",
      city_municipality: "Davao City",
      barangay: "Buhangin",
      postal_code: "8000",
    },
    packing: {
      package_type: "BOX",
      added_grams: 170,
      added_length_mm: 30,
      added_width_mm: 25,
      added_height_mm: 20,
      note: "Compression-packed in a polybag inside a corrugated box",
    },
    description:
      "Davao sports and outdoor equipment dealer shipping from Mindanao.",
  }),
  seller({
    slug: "carmen-petcare",
    name: "Carmen Petcare",
    first_name: "Liza",
    last_name: "Mabalot",
    contact_name: "Liza Mabalot",
    contact_phone: "09231000707",
    street_address: "Stall 12, Max Suniel Street",
    landmark: "Inside the Carmen market annex",
    locality: {
      iso_province_code: "PH-MDR",
      region: "Northern Mindanao",
      city_municipality: "Cagayan de Oro",
      barangay: "Carmen",
      postal_code: "9000",
    },
    packing: {
      package_type: "BOX",
      added_grams: 120,
      added_length_mm: 20,
      added_width_mm: 20,
      added_height_mm: 15,
      note: "Moisture barrier liner for feed, taped corrugated box",
    },
    description:
      "Cagayan de Oro pet supply stall shipping from Northern Mindanao.",
  }),
  seller({
    slug: "bonuan-wellness",
    name: "Bonuan Wellness",
    first_name: "Grace",
    last_name: "Ocampo",
    contact_name: "Grace Ocampo",
    contact_phone: "09241000808",
    street_address: "45 Mayombo District Road",
    landmark: "Near the Bonuan Gueset health centre",
    locality: {
      iso_province_code: "PH-PAN",
      region: "Ilocos Region",
      city_municipality: "Dagupan",
      barangay: "Bonuan Gueset",
      postal_code: "2400",
    },
    packing: {
      package_type: "BOX",
      added_grams: 85,
      added_length_mm: 15,
      added_width_mm: 15,
      added_height_mm: 10,
      note: "Bubble-wrapped bottles in a small corrugated box",
    },
    description:
      "Pangasinan health, wellness and personal care supplier shipping from Ilocos.",
  }),
]

export const sellerBySlug = (slug: string): PhSellerFixture => {
  const found = PH_SELLERS.find((s) => s.slug === slug)
  if (!found) {
    throw new Error(`no PH fixture seller with slug "${slug}"`)
  }
  return found
}
