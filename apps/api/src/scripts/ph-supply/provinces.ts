/**
 * F-32 · Philippine locality model for PH fixture supply.
 *
 * The 77 ISO 3166-2:PH subdivision entries are NOT restated here. They are read
 * out of the one copy the repository already keeps — `packages/vendor`'s
 * `country-states.ts` — so a caller names a locality by its ISO code and the
 * province string comes from that copy. A mistyped province name becomes an
 * unresolvable code rather than a plausible-looking address.
 *
 * The copy is read from disk rather than imported, because `packages/vendor` is
 * an ESM package and this script runs inside the CommonJS API app: a static
 * import across that boundary typechecks as TS1479 and would make the
 * provisioner unloadable. The parse is strict — exactly 77 unique entries, NCR
 * present — so a reformat upstream throws here instead of silently yielding a
 * shorter list. `__tests__/ph-supply-db.unit.spec.ts` cross-checks the parsed
 * map against the module's own export, where the import is legal, so the two
 * can never drift.
 *
 * NCR has no province. ISO assigns the National Capital Region the code
 * `PH-00` with the name "Metro Manila", and that is the value used for the
 * province level of an NCR address, flagged `ncr: true`. No province is
 * invented for a region that does not have one.
 */

import fs from "fs"
import path from "path"

export const PH_ISO_PROVINCE_COUNT = 77
export const NCR_ISO_CODE = "PH-00"
export const NCR_REGION_NAME = "National Capital Region"

export const COUNTRY_STATES_RELATIVE_PATH = path.join(
  "packages",
  "vendor",
  "src",
  "lib",
  "data",
  "country-states.ts"
)

const walkUpFor = (start: string, relative: string): string | null => {
  let dir = start
  for (let depth = 0; depth < 10; depth++) {
    const candidate = path.join(dir, relative)
    if (fs.existsSync(candidate)) {
      return candidate
    }
    const parent = path.dirname(dir)
    if (parent === dir) {
      return null
    }
    dir = parent
  }
  return null
}

export function locateCountryStates(): string {
  const found =
    walkUpFor(__dirname, COUNTRY_STATES_RELATIVE_PATH) ??
    walkUpFor(process.cwd(), COUNTRY_STATES_RELATIVE_PATH)
  if (!found) {
    throw new Error(
      `cannot locate ${COUNTRY_STATES_RELATIVE_PATH} from ${__dirname} or ${process.cwd()}; refusing to invent Philippine provinces`
    )
  }
  return found
}

const PH_BLOCK = /\n\s{2}PH:\s*\{\s*\n\s*type:\s*"[a-z]+",\s*\n\s*options:\s*\{([\s\S]*?)\n\s{4}\},/
const ENTRY_SOURCE = '"(PH-[A-Z0-9]{2,3})":\\s*"([^"]+)"'

export function parsePhProvinces(source: string): Record<string, string> {
  const block = PH_BLOCK.exec(source)
  if (!block) {
    throw new Error(
      "the PH entry of countryProvinceMap could not be found in country-states.ts; its shape changed and the provinces must not be guessed"
    )
  }

  const options: Record<string, string> = {}
  const names = new Set<string>()
  const entry = new RegExp(ENTRY_SOURCE, "g")
  let match = entry.exec(block[1])
  while (match !== null) {
    const [, code, name] = match
    if (options[code]) {
      throw new Error(`ISO code ${code} appears twice in country-states.ts`)
    }
    if (names.has(name)) {
      throw new Error(`province name "${name}" appears twice in country-states.ts`)
    }
    options[code] = name
    names.add(name)
    match = entry.exec(block[1])
  }

  const count = Object.keys(options).length
  if (count !== PH_ISO_PROVINCE_COUNT) {
    throw new Error(
      `expected ${PH_ISO_PROVINCE_COUNT} ISO 3166-2:PH subdivision entries, parsed ${count}`
    )
  }
  if (!options[NCR_ISO_CODE]) {
    throw new Error(`ISO code ${NCR_ISO_CODE} is absent; NCR cannot be addressed`)
  }

  return options
}

export const PH_PROVINCES: Readonly<Record<string, string>> = Object.freeze(
  parsePhProvinces(fs.readFileSync(locateCountryStates(), "utf8"))
)

export const PH_PROVINCE_NAMES: ReadonlySet<string> = new Set(
  Object.values(PH_PROVINCES)
)

export const NCR_PROVINCE_NAME = PH_PROVINCES[NCR_ISO_CODE]

export interface PhLocalityInput {
  iso_province_code: string
  region: string
  city_municipality: string
  barangay: string
  postal_code: string
}

export interface PhLocality extends PhLocalityInput {
  country_code: "ph"
  province: string
  ncr: boolean
}

export function resolveLocality(input: PhLocalityInput): PhLocality {
  const province = PH_PROVINCES[input.iso_province_code]
  if (!province) {
    throw new Error(
      `${input.iso_province_code} is not an ISO 3166-2:PH subdivision code`
    )
  }
  const ncr = input.iso_province_code === NCR_ISO_CODE
  if (ncr && input.region !== NCR_REGION_NAME) {
    throw new Error(
      `${NCR_ISO_CODE} is the National Capital Region; region "${input.region}" contradicts it`
    )
  }
  if (!ncr && input.region === NCR_REGION_NAME) {
    throw new Error(
      `region "${NCR_REGION_NAME}" requires ISO code ${NCR_ISO_CODE}, not ${input.iso_province_code}`
    )
  }
  return { ...input, country_code: "ph", province, ncr }
}

export function isIsoProvinceName(name: string): boolean {
  return PH_PROVINCE_NAMES.has(name)
}
