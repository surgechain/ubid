import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

import { CategoryArt, type Motif } from "@/components/ubid/CategoryArt/CategoryArt"
import { PreviewChip } from "@/components/ubid/PreviewChip/PreviewChip"

/**
 * Flash Deals — the shape of the module, before the mechanic behind it exists.
 *
 * Sellers cannot schedule a flash price yet, so there are no real flash deals to
 * show. Rather than dress live listings up as deals or invent a discount, every
 * tile here is a drawn example: no product link, no real price, a countdown that
 * is visibly an example rather than a running clock, and disabled controls.
 *
 * The rule this module exists to respect: a strikethrough price must be a price
 * someone could actually have paid. Until price history can prove that, no
 * percentage and no crossed-out price appears anywhere on uBid.
 */
const EXAMPLES: { motif: Motif; label: string }[] = [
  { motif: "electronics", label: "Electronics" },
  { motif: "toys", label: "Toys & games" },
  { motif: "beauty", label: "Beauty" },
  { motif: "home", label: "Home" },
  { motif: "auto", label: "Auto" },
  { motif: "grocery", label: "Grocery" },
]

export const FlashDealsPreview = () => (
  <section className="w-full bg-accent-secondary py-7" aria-labelledby="flash-deals-heading">
    <div className="mx-auto w-full max-w-[1400px] px-4 lg:px-8">
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 id="flash-deals-heading" className="text-xl font-bold tracking-tight text-primary lg:text-2xl">
            Flash deals
          </h2>
          <PreviewChip />
          <p className="w-full text-sm text-secondary sm:w-auto">
            Not live yet — sellers can&rsquo;t schedule a flash price on uBid today. These are examples of
            how a deal will look.
          </p>
        </div>
        <LocalizedClientLink
          href="/flash-deals"
          className="text-sm font-semibold text-accent underline underline-offset-4 hover:opacity-80"
        >
          How flash deals will work
        </LocalizedClientLink>
      </div>

      <ul className="mt-4 flex snap-x snap-mandatory gap-3 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {EXAMPLES.map((e) => (
          <li
            key={e.motif}
            className="w-[44vw] flex-none snap-start rounded-lg border border-primary bg-primary p-2.5 sm:w-[30%] lg:w-[calc((100%-3.75rem)/6)]"
          >
            <div className="relative overflow-hidden rounded-md">
              <CategoryArt motif={e.motif} className="aspect-[4/3] w-full" />
              <span className="absolute left-2 top-2 rounded-full bg-primary px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-secondary">
                Example
              </span>
            </div>
            <p className="mt-2 truncate text-sm font-medium text-primary">{e.label}</p>
            <div className="mt-1 flex items-baseline gap-1.5">
              <span className="text-base font-bold text-primary">&#8369;&mdash;</span>
              <span className="text-xs text-secondary">flash price</span>
            </div>
            <p className="mt-1 text-[11px] font-medium text-secondary">Ends in &mdash;:&mdash;&mdash;:&mdash;&mdash;</p>
            <span
              aria-disabled="true"
              className="mt-2 flex w-full cursor-not-allowed items-center justify-center rounded-full border border-primary py-1.5 text-xs font-semibold text-disabled"
            >
              Add
            </span>
          </li>
        ))}
      </ul>
    </div>
  </section>
)
