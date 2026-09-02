import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

/**
 * Sell on uBid — one compact band, not a homepage-dominating banner.
 *
 * The homepage is for shopping; this is a link out to the seller funnel, sized
 * accordingly. The full pitch lives on /start-selling.
 */
export const SellerCta = () => (
  <section className="w-full pb-10 pt-3" aria-label="Sell on uBid">
    <div className="mx-auto w-full max-w-[1400px] px-4 lg:px-8">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 rounded-xl border border-primary bg-secondary px-5 py-4">
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <p className="text-base font-bold text-primary">Sell on uBid</p>
          <p className="text-sm text-secondary">
            Import your existing catalogue and reach buyers already comparing sellers.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <LocalizedClientLink
            href="/start-selling"
            className="rounded-full bg-action px-5 py-2.5 text-sm font-semibold text-action-on-primary transition-opacity hover:opacity-90"
          >
            Start selling
          </LocalizedClientLink>
          <LocalizedClientLink
            href="/how-it-works"
            className="rounded-full border border-primary px-5 py-2.5 text-sm font-semibold text-primary transition-colors hover:bg-primary"
          >
            How uBid works
          </LocalizedClientLink>
        </div>
      </div>
    </div>
  </section>
)
