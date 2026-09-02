import Image from "next/image"

import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { Carousel } from "@/components/ubid/Carousel/Carousel"
import type { HighlightStore } from "@/lib/data/highlights"

/**
 * Popular stores — real seller data, merchandised.
 *
 * Each card shows the store's own products rather than a name in a box. No
 * rating, no sales volume, no "top seller" badge: none of that exists in the
 * backend and inventing it would be inventing reputation.
 *
 * "Popular" here means what the API says it means — number of live listings —
 * and the card states it rather than implying demand.
 */
export const StoreRail = ({ stores }: { stores: HighlightStore[] }) => {
  if (!stores.length) return null

  return (
    <section className="mx-auto w-full max-w-[1440px] px-4 py-5 lg:px-6" data-testid="store-rail">
      <div className="mb-3 flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:justify-between">
        <div className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-3">
          <h2 className="text-xl font-bold tracking-tight text-primary lg:text-2xl">
            Popular stores
          </h2>
          <p className="text-sm text-secondary">Ranked by live listings</p>
        </div>
        <LocalizedClientLink
          href="/stores"
          className="text-sm font-medium text-action underline underline-offset-2"
        >
          All stores
        </LocalizedClientLink>
      </div>

      <Carousel ariaLabel="Popular stores" className="gap-4 pb-1">
        {stores.slice(0, 8).map((s) => (
          <div key={s.id} className="w-[80vw] flex-none snap-start sm:w-[46%] lg:w-[336px]">
            <LocalizedClientLink
              href={`/sellers/${s.handle}`}
              className="flex h-full flex-col overflow-hidden rounded-lg border border-primary bg-component transition-shadow hover:shadow-md"
            >
              <span className="grid grid-cols-3 gap-px bg-secondary">
                {(s.thumbnails?.length ? s.thumbnails : [null, null, null])
                  .slice(0, 3)
                  .map((t, i) => (
                    <span key={i} className="relative block aspect-square bg-component">
                      {t ? (
                        <Image src={t} alt="" fill sizes="90px" className="object-cover" />
                      ) : null}
                    </span>
                  ))}
              </span>
              <span className="flex flex-1 items-center gap-3 p-3">
                <span
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-action text-sm font-bold text-action-on-primary"
                  aria-hidden="true"
                >
                  {s.name
                    .split(" ")
                    .map((w) => w[0])
                    .join("")
                    .slice(0, 2)
                    .toUpperCase()}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold text-primary">{s.name}</span>
                  <span className="block truncate text-xs text-secondary">
                    {s.top_category ? `Mostly ${s.top_category.toLowerCase()} · ` : ""}
                    <span className="tabular-nums">{s.listing_count} listings</span>
                  </span>
                </span>
                <span className="shrink-0 text-xs font-semibold text-action underline underline-offset-2">
                  View store
                </span>
              </span>
            </LocalizedClientLink>
          </div>
        ))}
      </Carousel>
    </section>
  )
}
