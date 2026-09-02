import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

/**
 * Secondary marketplace navigation, on the light band beneath the blue bar.
 *
 * Entries with no working feature behind them link to an explanatory page and
 * carry a visible "Soon" marker — never styled to look operational.
 */
type NavItem = { label: string; href: string; soon?: boolean }

export const MARKETPLACE_NAV: NavItem[] = [
  { label: "Categories", href: "/categories" },
  { label: "Best deals", href: "/best-deals" },
  { label: "Price drops", href: "/price-drops", soon: true },
  { label: "Make an offer", href: "/make-an-offer", soon: true },
  { label: "Wanted", href: "/wanted", soon: true },
  { label: "Live", href: "/live", soon: true },
  { label: "Stores", href: "/stores" },
]

export const MarketplaceNav = ({ className = "" }: { className?: string }) => (
  <nav
    className={`flex items-center gap-1 overflow-x-auto ${className}`}
    aria-label="Marketplace sections"
    data-testid="marketplace-nav"
  >
    {MARKETPLACE_NAV.map((item) => (
      <LocalizedClientLink
        key={item.href}
        href={item.href}
        className="group flex items-center gap-1.5 whitespace-nowrap rounded-sm px-3 py-2 text-sm font-medium text-primary transition-colors hover:bg-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-action"
        data-testid={`marketplace-nav-${item.href.replace("/", "")}`}
      >
        {item.label}
        {item.soon ? (
          <span className="rounded-full bg-accent-secondary px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-accent">
            Soon
          </span>
        ) : null}
      </LocalizedClientLink>
    ))}
  </nav>
)
