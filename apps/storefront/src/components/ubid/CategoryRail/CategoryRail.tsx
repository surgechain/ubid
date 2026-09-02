import Image from "next/image"

import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { Carousel } from "@/components/ubid/Carousel/Carousel"
import { listCategories } from "@/lib/data/categories"

/**
 * Compact category strip — the small beat between the hero and the first
 * product rail. Tiles are ~96px so ten fit across a desktop row.
 *
 * Only categories with real artwork are shown; the rest stay in /categories
 * rather than appearing as empty circles.
 */
const ART = [
  "sandals", "sneakers", "boots", "sport", "accessories",
  "slides", "chelsea-boots", "wallets", "running", "winter-boots",
]

export const CategoryRail = async () => {
  const { parentCategories, categories } = (await listCategories().catch(() => ({
    parentCategories: [],
    categories: [],
  }))) as { parentCategories: { id: string; name: string; handle: string }[]; categories: { id: string; name: string; handle: string }[] }

  const all = [...(parentCategories ?? []), ...(categories ?? [])]
  const seen = new Set<string>()
  const tiles = ART.map((h) => all.find((c) => c.handle === h))
    .filter((c): c is { id: string; name: string; handle: string } => {
      if (!c || seen.has(c.handle)) return false
      seen.add(c.handle)
      return true
    })

  if (!tiles.length) return null

  return (
    <section
      className="mx-auto w-full max-w-[1440px] px-4 py-4 lg:px-6"
      aria-label="Shop by category"
      data-testid="category-rail"
    >
      <div className="mb-2 flex items-baseline justify-between gap-4">
        <h2 className="text-lg font-bold tracking-tight text-primary lg:text-xl">
          Shop by category
        </h2>
        <LocalizedClientLink
          href="/categories"
          className="text-sm font-medium text-action underline underline-offset-2"
        >
          View all
        </LocalizedClientLink>
      </div>
      <Carousel ariaLabel="Shop by category" className="gap-5">
        {tiles.map((c) => (
          <LocalizedClientLink
            key={c.id}
            href={`/categories/${c.handle}`}
            className="group flex w-[84px] flex-none snap-start flex-col items-center gap-1.5 text-center lg:w-[104px]"
          >
            <span className="relative block h-[72px] w-[72px] overflow-hidden rounded-full lg:h-[92px] lg:w-[92px]">
              <Image
                src={`/images/ubid/cat/${c.handle}.png`}
                alt=""
                fill
                sizes="92px"
                className="object-cover transition-transform duration-200 group-hover:scale-105"
              />
            </span>
            <span className="text-xs font-medium leading-tight text-primary group-hover:underline lg:text-sm">
              {c.name}
            </span>
          </LocalizedClientLink>
        ))}
      </Carousel>
    </section>
  )
}
