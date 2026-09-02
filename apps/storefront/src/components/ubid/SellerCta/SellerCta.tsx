import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

/**
 * Seller acquisition. Compact by instruction — a full-bleed dark banner ate too
 * much of the page for a message that only needs one line and one button.
 * Orange is the seller/competition signal in the uBid palette, so the action
 * carries it while the surface stays light.
 */
export const SellerCta = () => (
  <section className="mx-auto w-full max-w-[1440px] px-4 py-6 lg:px-6" data-testid="seller-cta">
    <div className="flex flex-col gap-4 rounded-lg border border-accent bg-accent-secondary px-5 py-5 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <h2 className="text-lg font-bold tracking-tight text-primary lg:text-xl">Sell on uBid</h2>
        <p className="mt-0.5 text-sm text-secondary">
          Turn your inventory into an online store.
        </p>
      </div>
      <LocalizedClientLink
        href="/start-selling"
        className="shrink-0 rounded-full bg-accent px-6 py-3 text-sm font-bold uppercase tracking-wide text-accent-on transition-opacity hover:opacity-90"
        data-testid="seller-cta-button"
      >
        Start selling
      </LocalizedClientLink>
    </div>
  </section>
)
