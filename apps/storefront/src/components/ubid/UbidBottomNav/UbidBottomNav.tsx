import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

/**
 * Mobile bottom navigation.
 *
 * Designed for the full uBid shape, but entries whose feature does not exist yet
 * are rendered disabled with a "Soon" marker rather than linking somewhere that
 * pretends to work.
 */
const ITEMS: {
  label: string
  href: string
  icon: React.ReactNode
  soon?: boolean
}[] = [
  {
    label: "Home",
    href: "/",
    icon: (
      <path d="M3 10.5 12 3l9 7.5M5.5 9.5V20h13V9.5" />
    ),
  },
  {
    label: "Categories",
    href: "/categories",
    icon: <path d="M4 5h7v7H4zM13 5h7v7h-7zM4 14h7v6H4zM13 14h7v6h-7z" />,
  },
  {
    label: "Wanted",
    href: "/wanted",
    soon: true,
    icon: <path d="M12 3v18M5 8l7-5 7 5M5 8v8l7 5 7-5V8" />,
  },
  {
    label: "Alerts",
    href: "/notifications",
    soon: true,
    icon: <path d="M6 9a6 6 0 1 1 12 0c0 5 2 6 2 6H4s2-1 2-6M10 20a2 2 0 0 0 4 0" />,
  },
  {
    label: "Account",
    href: "/user",
    icon: <path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM4 20a8 8 0 0 1 16 0" />,
  },
]

export const UbidBottomNav = () => (
  <nav
    className="fixed inset-x-0 bottom-0 z-40 border-t bg-component pb-[env(safe-area-inset-bottom)] lg:hidden"
    aria-label="Primary"
    data-testid="ubid-bottom-nav"
  >
    <ul className="grid grid-cols-5">
      {ITEMS.map((item) => {
        const content = (
          <span className="flex flex-col items-center gap-1 py-2">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-5 w-5"
              aria-hidden="true"
            >
              {item.icon}
            </svg>
            <span className="text-[10px] font-medium leading-none">{item.label}</span>
            {item.soon ? (
              <span className="text-[8px] font-semibold uppercase tracking-wide text-accent">
                Soon
              </span>
            ) : null}
          </span>
        )

        return (
          <li key={item.href} className="text-center">
            {item.soon ? (
              <span
                className="block cursor-not-allowed text-secondary opacity-60"
                aria-disabled="true"
                title={`${item.label} is not available yet`}
              >
                {content}
              </span>
            ) : (
              <LocalizedClientLink
                href={item.href}
                className="block text-primary hover:text-action focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-action"
              >
                {content}
              </LocalizedClientLink>
            )}
          </li>
        )
      })}
    </ul>
  </nav>
)
