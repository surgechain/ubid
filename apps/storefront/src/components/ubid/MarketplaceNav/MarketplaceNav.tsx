import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

/**
 * Marketplace navigation, on the light band beneath the blue bar.
 *
 * Two groups, because they are two different jobs. The left group is shopping —
 * it is what most visitors came for and it gets the visual weight. The right
 * group explains how uBid works; those pages exist so the homepage does not
 * have to carry the explanation itself.
 *
 * Entries with no working feature behind them carry a visible "Soon" and are
 * never styled to look operational.
 */
type NavItem = { label: string; href: string; soon?: boolean }

export const SHOP_NAV: NavItem[] = [
  { label: "Categories", href: "/categories" },
  { label: "Flash deals", href: "/flash-deals", soon: true },
  { label: "Best deals", href: "/best-deals" },
  // Reachable from every page, signed in or not. The destination reports the
  // wheel's real state, so this link telling the truth does not depend on the
  // flag being read here.
  { label: "Free spin", href: "/rewards/spin" },
  { label: "Stores", href: "/stores" },
  { label: "Trending", href: "/trending" },
  { label: "Videos", href: "/videos" },
]

export const INFO_NAV: NavItem[] = [
  { label: "How uBid works", href: "/how-it-works" },
  { label: "Make an offer", href: "/make-an-offer", soon: true },
  { label: "Wanted", href: "/wanted", soon: true },
]

/** Kept for anything still importing the old flat list. */
export const MARKETPLACE_NAV: NavItem[] = [...SHOP_NAV, ...INFO_NAV]

const Soon = () => (
  <span className="rounded-full bg-accent-secondary px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-accent">
    Soon
  </span>
)

const Item = ({ item, muted }: { item: NavItem; muted?: boolean }) => (
  <LocalizedClientLink
    href={item.href}
    className={`group flex items-center gap-1.5 whitespace-nowrap rounded-sm px-3 py-2 transition-colors hover:bg-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-action ${
      muted ? "text-[13px] font-medium text-secondary" : "text-sm font-semibold text-primary"
    }`}
    data-testid={`marketplace-nav-${item.href.replace("/", "")}`}
  >
    {item.label}
    {item.soon ? <Soon /> : null}
  </LocalizedClientLink>
)

export const MarketplaceNav = ({ className = "" }: { className?: string }) => (
  <nav
    className={`flex items-center gap-1 overflow-x-auto ${className}`}
    aria-label="Marketplace sections"
    data-testid="marketplace-nav"
  >
    {SHOP_NAV.map((item) => (
      <Item key={item.href} item={item} />
    ))}
    <span aria-hidden="true" className="mx-2 h-5 w-px flex-none bg-primary opacity-20" />
    {INFO_NAV.map((item) => (
      <Item key={item.href} item={item} muted />
    ))}
  </nav>
)
