import Image from "next/image"
import { HttpTypes } from "@medusajs/types"

import { CartDropdown, MobileNavbar } from "@/components/cells"
import { UserDropdown } from "@/components/cells/UserDropdown/UserDropdown"
import CountrySelector from "@/components/molecules/CountrySelector/CountrySelector"
import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { NavbarSearch } from "@/components/molecules/NavbarSearch/NavbarSearch"
import { MarketplaceNav } from "@/components/ubid/MarketplaceNav/MarketplaceNav"
import { listCategories } from "@/lib/data/categories"
import { listRegions } from "@/lib/data/regions"
import { retrieveCustomer } from "@/lib/data/customer"

/**
 * uBid global header.
 *
 * Two bands: a uBid-blue primary bar carrying the logo, the dominant search and
 * the account/cart cluster, then a white marketplace nav. The previous
 * all-navy stack read as corporate; blue chrome over white content is the
 * mass-market retail pattern.
 *
 * The logo sits on a white plate because its wordmark is the dark logo ink and
 * its bag mark is the same blue as the band — knocked out or placed directly on
 * the blue, the mark would lose half its form.
 *
 * Orange is used once here, on Start selling, and nowhere else in the chrome.
 */
export const Header = async ({ locale }: { locale: string }) => {
  const user = await retrieveCustomer().catch(() => null)
  const isLoggedIn = Boolean(user)
  const regions = await listRegions()

  const { categories, parentCategories } = (await listCategories({
    query: { include_ancestors_tree: true },
  })) as {
    categories: HttpTypes.StoreProductCategory[]
    parentCategories: HttpTypes.StoreProductCategory[]
  }

  return (
    <header data-testid="header">
      {/* ---------- utility bar ---------- */}
      <div className="hidden bg-ubid-shell text-on-shell lg:block" data-testid="header-utility">
        <div className="mx-auto flex max-w-[1440px] items-center justify-between px-6 py-1.5 text-xs">
          <div className="flex items-center gap-4">
            <LocalizedClientLink
              href="/start-selling"
              className="rounded-full bg-accent px-3 py-1 font-semibold uppercase tracking-wide text-accent-on hover:opacity-90"
              data-testid="start-selling-link"
            >
              Start selling
            </LocalizedClientLink>
            <a href="/seller" className="hover:underline" data-testid="seller-center-link">
              Seller Center
            </a>
            <LocalizedClientLink href="/help" className="hover:underline" data-testid="help-link">
              Help
            </LocalizedClientLink>
          </div>

          <div className="flex items-center gap-4">
            <div
              /* "Shipping to" sits on the blue band, but the selector itself is a
                 light chip — forcing white on both made the country code vanish. */
              className="[&_label]:text-on-shell [&_button]:text-primary"
              data-testid="header-region"
            >
              <CountrySelector regions={regions} />
            </div>
            <span
              className="flex cursor-not-allowed items-center gap-1.5 opacity-80"
              aria-disabled="true"
              title="Notifications are not available yet"
              data-testid="header-notifications"
            >
              Notifications
              <span className="rounded-full bg-white/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide">
                Soon
              </span>
            </span>
            <LocalizedClientLink
              href={isLoggedIn ? "/user" : "/login"}
              className="hover:underline"
              data-testid="header-account-link"
            >
              {isLoggedIn ? "My account" : "Sign in"}
            </LocalizedClientLink>
          </div>
        </div>
      </div>

      {/* ---------- primary bar ---------- */}
      <div className="bg-ubid-shell">
        <div className="mx-auto flex max-w-[1440px] items-center gap-3 px-4 py-3 lg:gap-8 lg:px-6">
          <div className="flex items-center lg:hidden">
            <div className="[&_svg]:text-on-shell [&_button]:text-on-shell">
              <MobileNavbar parentCategories={parentCategories} categories={categories} />
            </div>
          </div>

          <LocalizedClientLink
            href="/"
            className="shrink-0 rounded-md bg-white px-3 py-1.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-white"
            data-testid="header-logo-link"
            aria-label="uBid.ph home"
          >
            <Image
              src="/images/ubid/ubid-logo-lockup.png"
              alt="uBid.ph"
              width={495}
              height={160}
              priority
              className="h-7 w-auto lg:h-9"
            />
          </LocalizedClientLink>

          <div className="min-w-0 flex-1 lg:mx-auto lg:max-w-[760px]" data-testid="header-search">
            <NavbarSearch
              className="[&_input]:bg-white [&_input]:text-primary [&_input]:placeholder:text-secondary"
              placeholder="Search products, brands or stores"
            />
          </div>

          <div className="flex shrink-0 items-center gap-2 text-on-shell lg:gap-4">
            <div className="[&_button]:text-on-shell [&_svg]:text-on-shell">
              <UserDropdown isLoggedIn={isLoggedIn} />
            </div>
            <div className="[&_button]:text-on-shell [&_svg]:text-on-shell [&_a]:text-on-shell">
              <CartDropdown />
            </div>
          </div>
        </div>
      </div>

      {/* ---------- marketplace sections (light band) ---------- */}
      <div className="border-b bg-component">
        <div className="mx-auto max-w-[1440px] px-2 lg:px-4">
          <MarketplaceNav className="py-1" />
        </div>
      </div>
    </header>
  )
}
