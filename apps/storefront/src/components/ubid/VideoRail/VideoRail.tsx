import Image from "next/image"

import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { Carousel } from "@/components/ubid/Carousel/Carousel"
import { PreviewChip } from "@/components/ubid/PreviewChip/PreviewChip"
import { PLACEHOLDER_VIDEOS } from "@/lib/placeholder/social"
import type { HighlightProduct } from "@/lib/data/highlights"
import { convertToLocale } from "@/lib/helpers/money"

/**
 * Featured videos — shoppable video shell.
 *
 * There is no video backend: no upload, no storage, no player, no stream. These
 * are static thumbnails with the controls a shoppable player would carry, so the
 * layout can be judged before the capability exists. The play and mute glyphs
 * are non-interactive by design — they are drawn, not wired.
 */
export const VideoRail = ({ products }: { products: HighlightProduct[] }) => {
  if (!products.length) return null
  const cards = PLACEHOLDER_VIDEOS.map((c, i) => ({ ...c, product: products[(i + 2) % products.length] }))

  return (
    <section className="mx-auto w-full max-w-[1440px] px-4 py-5 lg:px-6" data-testid="video-rail">
      <div className="mb-3 flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-3">
        <h2 className="flex items-center gap-2 text-xl font-bold tracking-tight text-primary lg:text-2xl">
          Featured videos
          <PreviewChip />
        </h2>
        <p className="text-sm text-secondary">See products in action</p>
      </div>

      <Carousel ariaLabel="Featured videos" className="gap-4 pb-1">
        {cards.map((c) => (
          <div key={c.handle} className="w-[68vw] flex-none snap-start sm:w-[40%] lg:w-[276px]">
            <article className="flex h-full flex-col overflow-hidden rounded-lg border border-primary bg-component">
              <div className="relative aspect-[9/16] w-full overflow-hidden">
                <Image
                  src={c.image}
                  alt=""
                  fill
                  sizes="(min-width:1024px) 24vw, 62vw"
                  className="object-cover"
                />
                {/* Drawn controls — a real player is not wired up yet. */}
                <span
                  aria-hidden="true"
                  className="absolute inset-0 flex items-center justify-center"
                >
                  <span className="flex h-14 w-14 items-center justify-center rounded-full bg-white/90">
                    <svg viewBox="0 0 24 24" className="ml-0.5 h-6 w-6 fill-current text-primary">
                      <path d="M8 5v14l11-7z" />
                    </svg>
                  </span>
                </span>
                <span
                  aria-hidden="true"
                  className="absolute right-3 top-3 flex h-8 w-8 items-center justify-center rounded-full bg-black/45"
                >
                  <svg viewBox="0 0 24 24" className="h-4 w-4 fill-none stroke-white" strokeWidth="2" strokeLinecap="round">
                    <path d="M4 9v6h4l5 4V5L8 9H4z" />
                    <path d="M17 9l4 6M21 9l-4 6" />
                  </svg>
                </span>
                <span className="absolute bottom-3 left-3 rounded-full bg-white/90 px-2.5 py-1 text-xs font-semibold text-primary">
                  {c.handle}
                </span>
              </div>
              <LocalizedClientLink
                href={`/products/${c.product.handle}`}
                className="flex items-center gap-2 p-3 transition-colors hover:bg-secondary"
              >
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
                  Shop
                </span>
              </LocalizedClientLink>
            </article>
          </div>
        ))}
      </Carousel>
    </section>
  )
}
