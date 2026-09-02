import Image from "next/image"

import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { Carousel } from "@/components/ubid/Carousel/Carousel"
import { PreviewChip } from "@/components/ubid/PreviewChip/PreviewChip"
import { PLACEHOLDER_TRENDING } from "@/lib/placeholder/social"
import { listProducts } from "@/lib/data/products"
import { convertToLocale } from "@/lib/helpers/money"

/**
 * Trending on uBid — social commerce shell.
 *
 * Structurally different from a product rail on purpose: the imagery runs
 * full-bleed to the card edge, the only chrome is a gradient at the foot for
 * handle legibility, and the shoppable moment is a small dark tag floating over
 * the picture rather than a card of specs. The dark tag is deliberate — it
 * separates content from the blue/orange store chrome, so this reads as
 * something a person made rather than another shelf.
 *
 * Creator identity is placeholder (lib/placeholder/social). The tagged product,
 * its price and its link are real catalogue data, so the shoppable path works
 * even while the social layer is unbuilt. No likes, views or follower counts
 * exist anywhere — inventing engagement is inventing evidence.
 */
export const TrendingRail = async ({ locale }: { locale: string }) => {
  // Resolve the tagged products by handle so each card's price and link are the
  // real catalogue entry for the item in that picture.
  const { response } = await listProducts({
    countryCode: locale,
    queryParams: { handle: PLACEHOLDER_TRENDING.map((c) => c.productHandle), limit: 20 },
  }).catch(() => ({ response: { products: [], count: 0 }, nextPage: null }))

  const byHandle = new Map(response.products.map((p) => [p.handle, p]))
  const cards = PLACEHOLDER_TRENDING.map((c) => {
    const p = byHandle.get(c.productHandle)
    if (!p) return null
    const price = p.variants
      ?.map((v) => v.calculated_price?.calculated_amount)
      .filter((n): n is number => typeof n === "number")
      .sort((a, b) => a - b)[0]
    const currency = p.variants?.find((v) => v.calculated_price?.currency_code)
      ?.calculated_price?.currency_code
    return { ...c, title: p.title ?? "", price, currency }
  }).filter((c): c is NonNullable<typeof c> => c !== null && typeof c.price === "number")

  if (!cards.length) return null

  return (
    <section className="mx-auto w-full max-w-[1440px] px-4 py-6 lg:px-6" data-testid="trending-rail">
      <div className="mb-4 flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-3">
        <h2 className="flex items-center gap-2 text-xl font-bold tracking-tight text-primary lg:text-2xl">
          Trending on uBid
          <PreviewChip />
        </h2>
        <p className="text-sm text-secondary">Shop creator finds</p>
      </div>

      <Carousel ariaLabel="Trending on uBid" className="gap-5" arrows="inset" dots>
        {cards.map((c) => {
          const price = convertToLocale({
            amount: c.price!,
            currency_code: c.currency ?? "",
            maximumFractionDigits: 0,
          })
          return (
            <article
              key={c.handle}
              className="relative h-[420px] w-[89vw] flex-none snap-start overflow-hidden rounded-[10px] sm:w-[60%] lg:h-[470px] lg:w-[calc((100%-2*1.25rem)/3)]"
            >
              <Image
                src={c.image}
                alt=""
                fill
                sizes="(min-width:1024px) 31vw, 89vw"
                className="object-cover"
              />

              {/* Only chrome on the image: a foot gradient so the handle stays legible. */}
              <div
                aria-hidden="true"
                className="absolute inset-x-0 bottom-0 h-2/5 bg-gradient-to-t from-black/75 via-black/30 to-transparent"
              />

              {/* Shoppable tag + the hotspot that ties it to the product in shot. */}
              <LocalizedClientLink
                href={`/products/${c.productHandle}`}
                className="group absolute left-4 top-1/2 z-10 max-w-[74%] -translate-y-1/2 rounded-lg bg-black/85 px-3.5 py-2.5 text-left backdrop-blur-sm transition-colors hover:bg-black focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
                data-testid="trending-product-tag"
              >
                <span className="block truncate text-[13px] font-medium leading-tight text-white">
                  {c.title}
                </span>
                <span className="mt-0.5 flex items-center gap-1.5 text-[15px] font-bold leading-tight text-white">
                  {price}
                  <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 fill-none stroke-current stroke-[2.5]" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M5 12h14M13 6l6 6-6 6" />
                  </svg>
                </span>
              </LocalizedClientLink>
              <span
                aria-hidden="true"
                className="absolute left-9 top-1/2 z-10 mt-[58px] h-3.5 w-3.5 -translate-y-1/2 rounded-full bg-white ring-[5px] ring-white/35"
              />

              <span className="absolute bottom-4 left-4 z-10 text-sm font-semibold text-white drop-shadow">
                {c.handle}
              </span>
            </article>
          )
        })}
      </Carousel>
    </section>
  )
}
