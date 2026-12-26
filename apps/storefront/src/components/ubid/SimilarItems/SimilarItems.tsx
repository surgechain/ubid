import { HttpTypes } from "@medusajs/types"

import { ProductCard } from "@/components/organisms"
import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

/**
 * The "Similar items" rail under a product.
 *
 * A horizontal scroller on phones and a grid on wider screens, done with CSS
 * only — no carousel library. The rail is a list of links: a shopper on a slow
 * phone, a keyboard user tabbing through, and a crawler all get every card
 * without waiting for JavaScript, which a JS carousel cannot promise.
 *
 * It says nothing about how fast anything is selling, how many are left or how
 * long a price lasts. The data behind this rail cannot support those claims,
 * so the rail does not make them.
 */
export const SimilarItems = ({
  products,
  categoryName,
  categoryHandle,
}: {
  products: HttpTypes.StoreProduct[]
  categoryName?: string | null
  categoryHandle?: string | null
}) => {
  // Nothing related is a real state. Showing an empty rail, or padding it with
  // whatever the shop sells, is worse than showing no rail at all.
  if (!products.length) return null

  return (
    <section className="w-full py-8" data-testid="similar-items" aria-labelledby="similar-items-heading">
      <div className="mb-6 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2
          id="similar-items-heading"
          className="heading-lg font-bold uppercase tracking-tight"
        >
          Similar items
        </h2>

        {categoryHandle && categoryName ? (
          <LocalizedClientLink
            href={`/categories/${categoryHandle}`}
            className="label-md text-action underline underline-offset-4 hover:no-underline"
            data-testid="similar-items-see-more"
          >
            See more in {categoryName}
          </LocalizedClientLink>
        ) : null}
      </div>

      {/*
        One list, two layouts. On phones it scrolls sideways with snap points
        and the cards keep a fixed width; from md up the same list becomes a
        grid and the scrolling rules switch off.
      */}
      <ul
        className="
          -mx-4 flex snap-x snap-mandatory gap-4 overflow-x-auto px-4 pb-2
          [scrollbar-width:thin]
          md:mx-0 md:grid md:grid-cols-3 md:gap-6 md:overflow-visible md:px-0 md:pb-0
          lg:grid-cols-4
        "
        data-testid="similar-items-list"
      >
        {products.map((product) => (
          <li
            key={product.id}
            className="w-[60vw] min-w-[200px] max-w-[260px] shrink-0 snap-start md:w-auto md:min-w-0 md:max-w-none"
          >
            <ProductCard
              product={product}
              imagePriority={false}
              className="h-full w-full min-w-0 lg:w-full"
            />
          </li>
        ))}
      </ul>
    </section>
  )
}
