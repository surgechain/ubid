import Image from "next/image"

import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { PreviewChip } from "@/components/ubid/PreviewChip/PreviewChip"
import { PLACEHOLDER_TRENDING } from "@/lib/placeholder/social"
import type { HighlightProduct } from "@/lib/data/highlights"
import { convertToLocale } from "@/lib/helpers/money"

/**
 * Trending on uBid — social commerce shell.
 *
 * Creator identity and captions are placeholder (see lib/placeholder/social).
 * The tagged product on each card is real catalogue data, so the card shape and
 * the click-through are honest even while the social layer is unbuilt.
 */
export const TrendingRail = ({ products }: { products: HighlightProduct[] }) => {
  if (!products.length) return null
  const cards = PLACEHOLDER_TRENDING.map((c, i) => ({ ...c, product: products[i % products.length] }))

  return (
    <section className="mx-auto w-full max-w-[1440px] px-4 py-5 lg:px-6" data-testid="trending-rail">
      <div className="mb-3 flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:justify-between">
        <div className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-3">
          <h2 className="flex items-center gap-2 text-xl font-bold tracking-tight text-primary lg:text-2xl">
            Trending on uBid
            <PreviewChip />
          </h2>
          <p className="text-sm text-secondary">See what people are finding</p>
        </div>
      </div>

      <ul className="no-scrollbar -mx-2 flex snap-x snap-mandatory gap-4 overflow-x-auto px-2 pb-1 lg:grid lg:grid-cols-3 lg:overflow-visible">
        {cards.map((c) => (
          <li key={c.handle} className="w-[86vw] flex-none snap-start sm:w-[52%] lg:w-auto">
            <article className="group flex h-full flex-col overflow-hidden rounded-lg border border-primary bg-component">
              <div className="relative h-[240px] w-full overflow-hidden sm:h-[300px] lg:h-[340px]">
                <Image
                  src={c.image}
                  alt=""
                  fill
                  sizes="(min-width:1024px) 33vw, 78vw"
                  className="object-cover"
                />
                <span className="absolute left-3 top-3 rounded-full bg-white/90 px-2.5 py-1 text-xs font-semibold text-primary">
                  {c.handle}
                </span>
              </div>
              <div className="flex flex-1 flex-col gap-3 p-4">
                <p className="text-sm text-primary">{c.caption}</p>
                <LocalizedClientLink
                  href={`/products/${c.product.handle}`}
                  className="mt-auto flex items-center gap-3 rounded-md border border-primary p-2 transition-colors hover:bg-secondary"
                >
                  <span className="relative block h-12 w-12 shrink-0 overflow-hidden rounded">
                    {c.product.thumbnail ? (
                      <Image src={c.product.thumbnail} alt="" fill sizes="48px" className="object-cover" />
                    ) : null}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs text-secondary">{c.product.title}</span>
                    <span className="block text-sm font-bold text-primary">
                      {convertToLocale({
                        amount: c.product.min_price,
                        currency_code: c.product.currency_code,
                        maximumFractionDigits: 0,
                      })}
                    </span>
                  </span>
                  <span className="shrink-0 text-xs font-semibold text-action underline underline-offset-2">
                    Shop this
                  </span>
                </LocalizedClientLink>
              </div>
            </article>
          </li>
        ))}
      </ul>
    </section>
  )
}
