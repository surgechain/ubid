import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

import { CategoryIcon, type Motif } from "@/components/ubid/CategoryArt/CategoryArt"

/**
 * "Get it all right here" — the departments uBid is being built to carry.
 *
 * None of these has a seller on it yet. The catalogue today is footwear, bags
 * and headwear, so every tile here links to selling rather than to an empty
 * results page, and the section says so once at the top instead of stamping
 * "coming soon" ten times.
 */
const DEPARTMENTS: { label: string; motif: Motif; handle: string }[] = [
  { label: "Grocery & food", motif: "grocery", handle: "grocery-food" },
  { label: "Home & living", motif: "furniture", handle: "home-living" },
  { label: "Tools & DIY", motif: "tools", handle: "tools-home-improvement" },
  { label: "Fashion", motif: "fashion", handle: "fashion" },
  { label: "Electronics", motif: "electronics", handle: "electronics" },
  { label: "Toys & games", motif: "toys", handle: "toys-games" },
  { label: "Health & wellness", motif: "health", handle: "health-wellness" },
  { label: "Baby & kids", motif: "baby", handle: "baby-kids" },
  { label: "Auto & motorcycle", motif: "auto", handle: "auto-motorcycle" },
  { label: "Beauty & care", motif: "beauty", handle: "beauty-personal-care" },
]

export const CategoryGrid = () => (
  <section className="w-full py-7" aria-labelledby="departments-heading">
    <div className="mx-auto w-full max-w-[1400px] px-4 lg:px-8">
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1">
        <h2 id="departments-heading" className="text-xl font-bold tracking-tight text-primary lg:text-2xl">
          Get it all right here
        </h2>
        <p className="text-sm text-secondary">
          Most of these have no sellers yet &mdash;{" "}
          <LocalizedClientLink href="/start-selling" className="font-semibold text-accent underline underline-offset-4">
            be the first
          </LocalizedClientLink>
        </p>
      </div>

      <ul className="mt-4 grid grid-cols-5 gap-x-3 gap-y-5 sm:grid-cols-5 lg:grid-cols-10">
        {DEPARTMENTS.map((d) => (
          <li key={d.label}>
            <LocalizedClientLink
              href={`/categories/${d.handle}`}
              className="group flex flex-col items-center gap-2 text-center focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
            >
              <CategoryIcon
                motif={d.motif}
                className="h-[68px] w-[68px] transition-transform group-hover:scale-105 lg:h-[76px] lg:w-[76px]"
              />
              <span className="text-[12px] font-medium leading-tight text-primary lg:text-[13px]">{d.label}</span>
            </LocalizedClientLink>
          </li>
        ))}
      </ul>
    </div>
  </section>
)
