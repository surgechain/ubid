/**
 * What the static pass reads, named explicitly rather than discovered.
 *
 * A glob over the whole repo would make the audit's reach a function of
 * whatever happens to be on disk; naming the directories means that MOVING a
 * surface out of the list is a visible edit to this file. A declared surface
 * that resolves to zero files is COULD_NOT_CHECK, not a pass — that is the
 * failure mode where a directory is renamed and the gate silently stops
 * guarding anything.
 */

export type Surface = {
  /** Repo-relative directory. */
  dir: string
  /** Why a buyer-visible claim can come out of here. */
  shows: string
}

export const SURFACES: readonly Surface[] = [
  {
    dir: "apps/api/src/lib/ubid-engagement",
    shows: "scarcity counts, badges, the welcome wheel, check-in streaks, cart nudges",
  },
  {
    dir: "apps/api/src/lib/ubid-missions",
    shows: "mission progress counts and reward amounts",
  },
  {
    dir: "apps/api/src/lib/ubid-trending",
    shows: "trending and best-deal shelves, which rank by a discount claim",
  },
  {
    dir: "apps/api/src/lib/ubid-alerts",
    shows: "price-drop and back-in-stock messages, which quote a was-price and a percentage",
  },
  {
    dir: "apps/api/src/lib/ubid-merchandising",
    shows: "flash deals and the visible-offer set, including was/now prices",
  },
  {
    dir: "apps/api/src/lib/ubid-groupbuy",
    shows: "team headcounts and how many more buyers a tier needs",
  },
  {
    dir: "apps/api/src/lib/ubid-calendar",
    shows: "upcoming-deal windows and their start/end countdowns",
  },
  {
    dir: "apps/api/src/api/store/ubid",
    shows: "every buyer-facing engagement route; what the storefront is handed",
  },
  {
    dir: "apps/storefront/src/components/ubid-scarcity",
    shows: "the rendered scarcity labels and deal countdowns",
  },
  {
    dir: "apps/storefront/src/components/ubid-rewards",
    shows: "the rendered wheel odds, missions, coupon wallet and its countdown",
  },
] as const

export const SCANNED_EXTENSIONS = [".ts", ".tsx"] as const

/** Specs build their own fixtures; a fabricated number in a fixture is a fixture. */
export const EXCLUDED_PATH_SEGMENTS = ["__tests__", "__mocks__", ".d.ts"] as const

/**
 * The one place a discount percentage may be computed. Named here so the rule
 * has a single exemption rather than a list of them.
 */
export const DISCOUNT_GUARD = "apps/api/src/lib/ubid-price-history/index.ts"
export const DISCOUNT_GUARD_FN = "substantiateDiscount"

/**
 * ⚠️ WHAT A PASS DOES NOT PROVE. Stated here because an audit trusted past its
 * reach is worse than none — the same reason ubid-fx/detect.ts lists its own
 * blind spots.
 */
export const COVERAGE_LIMITS = [
  "A fabricated figure that never touches any of the six static shapes. A SQL query that pads its own count (`greatest(count(*), 5)`), a constant in a config row, a number seeded into ubid_engagement_flag.config — all read as honest code to the static pass. Only the live pass reaches row content, and only for the flags it declares.",
  "Anything outside the ten declared surfaces. A new engagement directory is unguarded until it is added to SURFACES, and nothing here notices that it exists.",
  "Arithmetic inside a SQL string. Template-literal bodies are stripped before matching precisely so that SQL does not produce false hits, which means a floor or a multiplier written INSIDE a query is invisible to the static pass. ops/schema-guard/check.ts does not read query text either.",
  "Whether a number the code reads honestly is the RIGHT number. soldSince once read the wrong table and returned a true count of nothing; the shapes here were all clean while it did.",
  "An expression split across more than 12 physical lines, or one whose continuation is not parenthesis-balanced.",
  "Flags the live pass has no declared backing rule for. Those are reported as COULD NOT CHECK rather than assumed sound, but they are still unexamined.",
  "Whether a buyer-visible figure is reached by a code path at all. The static pass reads files, not call graphs: an acknowledged line in dead code and one on the product page are indistinguishable to it.",
] as const
