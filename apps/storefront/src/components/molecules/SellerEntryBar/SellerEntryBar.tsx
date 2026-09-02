/**
 * Seller acquisition strip.
 *
 * uBid is a two-sided marketplace: without a permanent, visible route into the
 * seller funnel, supply never becomes liquid. "Start Selling" leads to the
 * public pitch page; "Seller Login" goes straight to the existing Mercur seller
 * panel, which lives outside the locale-prefixed storefront routes and is
 * therefore a plain anchor, not a LocalizedClientLink.
 */
import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

export const SellerEntryBar = () => {
  return (
    <div
      className="border-b bg-component"
      data-testid="seller-entry-bar"
    >
      <div className="flex items-center justify-end gap-5 px-4 md:px-5 lg:px-8 py-1.5 text-xs">
        <LocalizedClientLink
          href="/start-selling"
          className="font-semibold uppercase tracking-wide hover:underline"
          data-testid="start-selling-link"
        >
          Start Selling
        </LocalizedClientLink>
        <span aria-hidden="true" className="text-secondary">|</span>
        <a
          href="/seller/login"
          className="hover:underline"
          data-testid="seller-login-link"
        >
          Seller Login
        </a>
        <span aria-hidden="true" className="text-secondary">|</span>
        <LocalizedClientLink href="/help" className="hover:underline" data-testid="help-link">
          Help
        </LocalizedClientLink>
      </div>
    </div>
  )
}
