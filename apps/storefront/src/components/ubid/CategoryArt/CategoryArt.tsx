/**
 * Illustrated merchandising art.
 *
 * uBid's live catalogue today is footwear, bags and headwear, but the
 * marketplace is being built for a far wider retail mix. Campaign art has to
 * show that mix without implying stock that does not exist, so every motif here
 * is a drawing rather than a photograph of a listing, and nothing in this file
 * ever carries a price or a buy control.
 *
 * Colours come from the locked brand ramps via CSS variables — no hex values
 * are written here, so a token change moves the whole system at once.
 */

export type Motif =
  | "toys"
  | "furniture"
  | "fashion"
  | "jewelry"
  | "auto"
  | "beauty"
  | "grocery"
  | "electronics"
  | "home"
  | "pet"
  | "tools"
  | "garden"
  | "health"
  | "footwear"
  | "bags"
  | "compete"
  | "sports"
  | "baby"

type Scheme = { field: string; wash: string; ink: string; pop: string }

/** Fields alternate warm and cool so a page of tiles reads as a retail mix. */
const SCHEMES: Record<Motif, Scheme> = {
  toys:        { field: "--accent-50",  wash: "--accent-100", ink: "--brand-900",  pop: "--accent-400" },
  furniture:   { field: "--brand-50",   wash: "--brand-100",  ink: "--brand-900",  pop: "--brand-500" },
  fashion:     { field: "--accent-25",  wash: "--accent-100", ink: "--brand-900",  pop: "--accent-400" },
  jewelry:     { field: "--brand-25",   wash: "--brand-100",  ink: "--brand-900",  pop: "--brand-400" },
  auto:        { field: "--brand-100",  wash: "--brand-200",  ink: "--brand-900",  pop: "--brand-600" },
  beauty:      { field: "--accent-50",  wash: "--accent-200", ink: "--brand-900",  pop: "--accent-500" },
  grocery:     { field: "--brand-50",   wash: "--brand-100",  ink: "--brand-900",  pop: "--accent-400" },
  electronics: { field: "--neutral-50", wash: "--neutral-100", ink: "--brand-900", pop: "--brand-500" },
  home:        { field: "--accent-25",  wash: "--accent-100", ink: "--brand-900",  pop: "--brand-500" },
  pet:         { field: "--brand-25",   wash: "--brand-100",  ink: "--brand-900",  pop: "--accent-400" },
  tools:       { field: "--neutral-50", wash: "--neutral-100", ink: "--brand-900", pop: "--accent-500" },
  garden:      { field: "--brand-50",   wash: "--brand-100",  ink: "--brand-900",  pop: "--brand-600" },
  health:      { field: "--brand-25",   wash: "--brand-50",   ink: "--brand-900",  pop: "--brand-500" },
  footwear:    { field: "--accent-25",  wash: "--accent-100", ink: "--brand-900",  pop: "--accent-400" },
  bags:        { field: "--brand-50",   wash: "--brand-100",  ink: "--brand-900",  pop: "--accent-400" },
  compete:     { field: "--brand-100",  wash: "--brand-200",  ink: "--brand-900",  pop: "--accent-400" },
  sports:      { field: "--brand-50",   wash: "--brand-100",  ink: "--brand-900",  pop: "--accent-400" },
  baby:        { field: "--accent-25",  wash: "--accent-100", ink: "--brand-900",  pop: "--brand-500" },
}

const v = (token: string) => `rgb(var(${token}))`

/** uBid's canonical departments and the motif each one is drawn with. */
export const DEPARTMENT_MOTIF: Record<string, Motif> = {
  electronics: "electronics",
  "home-living": "furniture",
  fashion: "fashion",
  "beauty-personal-care": "beauty",
  "toys-games": "toys",
  "grocery-food": "grocery",
  "auto-motorcycle": "auto",
  "sports-outdoors": "sports",
  "jewelry-watches": "jewelry",
  "tools-home-improvement": "tools",
  "health-wellness": "health",
  "baby-kids": "baby",
  "pet-supplies": "pet",
  // second level, so a child department page is drawn too
  "phones-tablets": "electronics",
  computers: "electronics",
  appliances: "home",
  "mens-fashion": "fashion",
  "womens-fashion": "fashion",
  shoes: "footwear",
  bags: "bags",
  accessories: "bags",
}

/**
 * Each motif draws inside a 120x120 box. Shapes are deliberately few and large
 * so they stay legible at 64px in a category strip and at 400px in a hero.
 */
const SHAPES: Record<Motif, (s: Scheme) => JSX.Element> = {
  toys: (s) => (
    <>
      <circle cx="40" cy="80" r="22" fill={v(s.pop)} />
      <rect x="62" y="58" width="34" height="34" rx="5" fill={v(s.ink)} />
      <rect x="70" y="24" width="34" height="34" rx="5" fill={v(s.pop)} opacity="0.85" />
      <path d="M24 44 L40 18 L56 44 Z" fill={v(s.ink)} />
    </>
  ),
  furniture: (s) => (
    <>
      <rect x="18" y="52" width="84" height="34" rx="10" fill={v(s.ink)} />
      <rect x="26" y="34" width="68" height="26" rx="9" fill={v(s.pop)} />
      <rect x="14" y="50" width="14" height="30" rx="7" fill={v(s.ink)} />
      <rect x="92" y="50" width="14" height="30" rx="7" fill={v(s.ink)} />
      <rect x="26" y="86" width="8" height="14" rx="3" fill={v(s.ink)} />
      <rect x="86" y="86" width="8" height="14" rx="3" fill={v(s.ink)} />
    </>
  ),
  fashion: (s) => (
    <>
      <path
        d="M44 22 L60 30 L76 22 L102 36 L92 56 L82 51 L82 98 L38 98 L38 51 L28 56 L18 36 Z"
        fill={v(s.ink)}
      />
      <path d="M50 24 Q60 40 70 24" fill="none" stroke={v(s.pop)} strokeWidth="5" strokeLinecap="round" />
    </>
  ),
  jewelry: (s) => (
    <>
      <circle cx="60" cy="74" r="26" fill="none" stroke={v(s.ink)} strokeWidth="9" />
      <path d="M44 34 L76 34 L86 48 L60 20 Z" fill={v(s.pop)} />
      <path d="M60 20 L86 48 L60 48 Z" fill={v(s.ink)} opacity="0.75" />
    </>
  ),
  auto: (s) => (
    <>
      <path d="M14 74 L20 56 L38 40 L82 40 L100 56 L106 74 Z" fill={v(s.ink)} />
      <path d="M42 46 L78 46 L90 58 L34 58 Z" fill={v(s.pop)} />
      <circle cx="36" cy="78" r="12" fill={v(s.pop)} />
      <circle cx="84" cy="78" r="12" fill={v(s.pop)} />
    </>
  ),
  beauty: (s) => (
    <>
      <rect x="26" y="52" width="24" height="48" rx="4" fill={v(s.ink)} />
      <path d="M26 52 L50 52 L50 30 L38 20 L26 30 Z" fill={v(s.pop)} />
      <rect x="66" y="44" width="30" height="56" rx="12" fill={v(s.ink)} />
      <rect x="76" y="26" width="10" height="20" rx="3" fill={v(s.pop)} />
    </>
  ),
  grocery: (s) => (
    <>
      <path d="M26 44 L94 44 L88 100 L32 100 Z" fill={v(s.ink)} />
      <path d="M44 44 V32 a16 16 0 0 1 32 0 V44" fill="none" stroke={v(s.ink)} strokeWidth="7" />
      <circle cx="52" cy="70" r="11" fill={v(s.pop)} />
      <path d="M70 82 q12 -18 20 -4 q-10 14 -20 4Z" fill={v(s.pop)} />
    </>
  ),
  electronics: (s) => (
    <>
      <rect x="22" y="28" width="76" height="50" rx="6" fill={v(s.ink)} />
      <rect x="30" y="36" width="60" height="34" rx="3" fill={v(s.pop)} />
      <path d="M12 84 L108 84 L100 96 L20 96 Z" fill={v(s.ink)} />
    </>
  ),
  home: (s) => (
    <>
      <path d="M32 48 L44 20 L60 20 L72 48 Z" fill={v(s.pop)} />
      <rect x="48" y="46" width="8" height="42" fill={v(s.ink)} />
      <rect x="36" y="88" width="32" height="10" rx="4" fill={v(s.ink)} />
      <path d="M78 96 q-6 -30 12 -40 q10 22 -4 40Z" fill={v(s.ink)} />
      <rect x="76" y="94" width="24" height="14" rx="4" fill={v(s.pop)} />
    </>
  ),
  pet: (s) => (
    <>
      <ellipse cx="60" cy="76" rx="26" ry="21" fill={v(s.ink)} />
      <ellipse cx="30" cy="46" rx="11" ry="14" fill={v(s.pop)} />
      <ellipse cx="50" cy="34" rx="11" ry="15" fill={v(s.ink)} />
      <ellipse cx="72" cy="34" rx="11" ry="15" fill={v(s.ink)} />
      <ellipse cx="92" cy="46" rx="11" ry="14" fill={v(s.pop)} />
    </>
  ),
  tools: (s) => (
    <>
      <path
        d="M78 20 a20 20 0 0 0 -22 30 L24 82 a9 9 0 0 0 13 13 l32 -32 a20 20 0 0 0 30 -22 l-14 14 -12 -3 -3 -12 Z"
        fill={v(s.ink)}
      />
      <circle cx="34" cy="86" r="5" fill={v(s.pop)} />
    </>
  ),
  garden: (s) => (
    <>
      <path d="M34 58 L86 58 L80 100 L40 100 Z" fill={v(s.ink)} />
      <path d="M86 66 L104 50 L104 40" fill="none" stroke={v(s.ink)} strokeWidth="7" strokeLinecap="round" />
      <path d="M60 54 q-4 -26 14 -32 q4 24 -14 32Z" fill={v(s.pop)} />
      <path d="M58 54 q-16 -12 -8 -26 q18 8 8 26Z" fill={v(s.pop)} opacity="0.8" />
    </>
  ),
  health: (s) => (
    <>
      <rect x="36" y="40" width="48" height="60" rx="10" fill={v(s.ink)} />
      <rect x="46" y="22" width="28" height="20" rx="6" fill={v(s.pop)} />
      <rect x="56" y="56" width="8" height="28" rx="3" fill={v(s.pop)} />
      <rect x="46" y="66" width="28" height="8" rx="3" fill={v(s.pop)} />
    </>
  ),
  footwear: (s) => (
    <>
      <path d="M20 76 q10 -30 34 -30 q6 14 22 18 l24 6 a10 10 0 0 1 8 10 v8 H20 Z" fill={v(s.ink)} />
      <path d="M20 86 h88 v8 a6 6 0 0 1 -6 6 H26 a6 6 0 0 1 -6 -6 Z" fill={v(s.pop)} />
    </>
  ),
  bags: (s) => (
    <>
      <path d="M28 46 L92 46 L98 100 L22 100 Z" fill={v(s.ink)} />
      <path d="M46 46 V34 a14 14 0 0 1 28 0 V46" fill="none" stroke={v(s.pop)} strokeWidth="7" />
      <rect x="50" y="62" width="20" height="14" rx="4" fill={v(s.pop)} />
    </>
  ),
  sports: (s) => (
    <>
      <circle cx="60" cy="62" r="34" fill={v(s.ink)} />
      <path d="M60 34 L78 47 L71 68 L49 68 L42 47 Z" fill={v(s.pop)} />
      <path d="M26 96 h68 a6 6 0 0 1 0 12 H26 a6 6 0 0 1 0 -12Z" fill={v(s.ink)} />
    </>
  ),
  baby: (s) => (
    <>
      <rect x="46" y="18" width="28" height="16" rx="6" fill={v(s.pop)} />
      <path d="M42 34 h36 l-5 52 a14 14 0 0 1 -26 0Z" fill={v(s.ink)} />
      <rect x="46" y="52" width="28" height="7" rx="3" fill={v(s.field)} />
      <circle cx="30" cy="86" r="14" fill={v(s.pop)} />
    </>
  ),
  /** Two price tags, one lower — the marketplace's own proposition. */
  compete: (s) => (
    <>
      <path d="M22 40 L62 40 L84 62 L52 94 L22 64 Z" fill={v(s.ink)} />
      <circle cx="40" cy="56" r="7" fill={v(s.field)} />
      <path d="M62 26 L98 26 L104 44 L74 44 Z" fill={v(s.pop)} />
      <circle cx="76" cy="35" r="4" fill={v(s.field)} />
    </>
  ),
}

/**
 * A drawn campaign panel. `bleed` pushes the motif to one side for hero use;
 * the default centres it for tiles and icons.
 */
export const CategoryArt = ({
  motif,
  className = "",
  bleed = false,
  plain = false,
}: {
  motif: Motif
  className?: string
  bleed?: boolean
  plain?: boolean
}) => {
  const s = SCHEMES[motif]

  // A wide panel for heroes and mosaic tiles.
  //
  // The field is painted in CSS rather than drawn in the SVG. Stretching an SVG
  // to fill a tile means every shape inside it stretches too — in a tall mosaic
  // tile the blocks came out visibly elongated. Keeping the motif in its own
  // square viewport, positioned rather than scaled, leaves it undistorted at any
  // tile shape, and leaves the left side clear for the headline.
  if (bleed) {
    return (
      <span
        aria-hidden="true"
        className={`block overflow-hidden ${className}`}
        style={{
          background: `radial-gradient(circle at 84% 6%, ${v(s.wash)} 0 34%, transparent 34.5%),
                       radial-gradient(circle at 62% 108%, ${v(s.wash)} 0 22%, transparent 22.5%),
                       ${v(s.field)}`,
        }}
      >
        <svg
          viewBox="0 0 120 120"
          preserveAspectRatio="xMidYMid meet"
          focusable="false"
          className="absolute right-[5%] top-1/2 h-[52%] max-w-[34%] -translate-y-1/2 sm:h-[74%] sm:max-w-[44%]"
        >
          {SHAPES[motif](s)}
        </svg>
      </span>
    )
  }

  return (
    <svg
      viewBox="0 0 120 120"
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      {plain ? null : (
        <>
          <rect x="0" y="0" width="120" height="120" fill={v(s.field)} />
          <circle cx="96" cy="24" r="46" fill={v(s.wash)} />
          <circle cx="18" cy="104" r="30" fill={v(s.wash)} opacity="0.7" />
        </>
      )}
      {SHAPES[motif](s)}
    </svg>
  )
}

/** Small line icon for dense category strips, drawn from the same motif set. */
export const CategoryIcon = ({ motif, className = "" }: { motif: Motif; className?: string }) => (
  <span
    className={`flex items-center justify-center overflow-hidden rounded-full ${className}`}
    style={{ background: v(SCHEMES[motif].field) }}
  >
    <CategoryArt motif={motif} plain className="h-[62%] w-[62%]" />
  </span>
)
