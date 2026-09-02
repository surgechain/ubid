import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

import { CategoryArt, type Motif } from "@/components/ubid/CategoryArt/CategoryArt"

/**
 * A department uBid wants but does not yet have sellers for.
 *
 * The owner's rule is that we never fabricate listings, so this renders drawn
 * subcategory tiles rather than pretend products, states plainly that nobody is
 * selling here yet, and turns the empty shelf into the one useful thing it can
 * be: an invitation to the seller who fills it first.
 */
export const SeedCategoryRail = ({
  title,
  blurb,
  tiles,
  tone = "plain",
}: {
  title: string
  blurb: string
  tiles: { label: string; motif: Motif }[]
  tone?: "plain" | "tinted"
}) => (
  <section
    className={`w-full py-7 ${tone === "tinted" ? "bg-secondary" : ""}`}
    aria-labelledby={`seed-${title.replace(/\W+/g, "-").toLowerCase()}`}
  >
    <div className="mx-auto w-full max-w-[1400px] px-4 lg:px-8">
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1">
        <div>
          <h2
            id={`seed-${title.replace(/\W+/g, "-").toLowerCase()}`}
            className="text-xl font-bold tracking-tight text-primary lg:text-2xl"
          >
            {title}
          </h2>
          <p className="mt-0.5 text-sm text-secondary">{blurb}</p>
        </div>
        <LocalizedClientLink
          href="/start-selling"
          className="rounded-full bg-action px-5 py-2.5 text-sm font-semibold text-action-on-primary transition-opacity hover:opacity-90"
        >
          Sell here first
        </LocalizedClientLink>
      </div>

      <ul className="mt-4 flex snap-x snap-mandatory gap-3 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {tiles.map((t) => (
          <li
            key={t.label}
            className="w-[40vw] flex-none snap-start sm:w-[26%] lg:w-[calc((100%-3rem)/5)]"
          >
            <div className="overflow-hidden rounded-lg border border-primary">
              <CategoryArt motif={t.motif} className="aspect-[4/3] w-full" />
            </div>
            <p className="mt-2 text-sm font-medium text-primary">{t.label}</p>
            <p className="text-xs text-secondary">No sellers yet</p>
          </li>
        ))}
      </ul>
    </div>
  </section>
)
