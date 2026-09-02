import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

/**
 * Price drops — visual shell only.
 *
 * A price drop is a claim about the past: "this costs less than it did". uBid
 * records no price history, so there is no drop that could be evidenced. The
 * API says so explicitly (`price_drops_available: false`).
 *
 * DEPENDENCY: a price-history table capturing offer price changes over time,
 * plus a job to snapshot them. Until that exists this section stays a shell —
 * it must never be populated by comparing sellers to each other, which is a
 * different thing entirely (that is Best deals).
 */
export const PriceDropsSection = () => (
  <section className="mx-auto w-full max-w-[1440px] px-4 py-5 lg:px-6" data-testid="price-drops">
    <div className="mb-3 flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-3">
      <h2 className="text-xl font-bold tracking-tight text-primary lg:text-2xl">Price drops</h2>
      <p className="text-sm text-secondary">When a seller lowers a price you were watching</p>
    </div>
    <div className="flex flex-col gap-3 rounded-lg border border-primary bg-secondary p-5 sm:flex-row sm:items-center sm:justify-between">
      <p className="max-w-[70ch] text-sm text-secondary">
        Not live yet. uBid has only just started recording what sellers charge, so
        there is no price history to compare against — and a drop shown without
        history is only a guess. This turns on once we have recorded enough to
        prove a price actually fell.
      </p>
      <LocalizedClientLink
        href="/best-deals"
        className="shrink-0 rounded-full border border-accent bg-accent-secondary px-4 py-2 text-sm font-semibold text-accent"
      >
        Compare sellers instead
      </LocalizedClientLink>
    </div>
  </section>
)
